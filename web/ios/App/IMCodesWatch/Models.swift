import Dispatch
import Foundation

enum SnapshotStatus: String, Codable, CaseIterable {
    case fresh
    case stale
    case switching
}

enum WatchSessionState: String, Codable, CaseIterable {
    case working
    case idle
    case error
    case stopped
}

struct WatchServerRow: Identifiable, Codable, Equatable {
    let id: String
    var name: String
    var baseUrl: String
    var isPinned: Bool? = nil
}

struct WatchRecentTextRow: Identifiable, Codable, Equatable {
    let eventId: String
    let type: String
    let text: String
    let ts: Double

    var id: String { eventId }
}

struct WatchQueueEntry: Identifiable, Codable, Equatable {
    let clientMessageId: String
    let text: String
    let status: String?
    let commandId: String?

    var id: String { clientMessageId }
}

struct WatchQueueReceipt: Identifiable, Codable, Equatable {
    let commandId: String
    let status: String
    let reason: String?

    var id: String { commandId }
}

struct WatchSessionRow: Identifiable, Codable, Equatable {
    var sessionName: String
    var serverId: String
    var title: String
    var state: WatchSessionState
    var agentBadge: String
    var isSubSession: Bool
    var parentTitle: String?
    var parentSessionName: String?
    var isPinned: Bool?
    var previewText: String?
    var previewUpdatedAt: Double?
    var isAiSummary: Bool?
    var aiSummarySourceUpdatedAt: Double?
    var recentText: [WatchRecentTextRow]?
    var queueEpoch: String?
    var queueAuthorityId: String?
    var transportPendingMessageVersion: Double?
    var transportPendingMessageEntries: [WatchQueueEntry]?
    var failedMessageEntries: [WatchQueueEntry]?
    var transportQueueReceipts: [WatchQueueReceipt]?
    var commandReceipts: [WatchQueueReceipt]?

    enum CodingKeys: String, CodingKey {
        case sessionName
        case serverId
        case title
        case state
        case agentBadge
        case isSubSession
        case parentTitle
        case parentSessionName
        case isPinned
        case previewText
        case previewUpdatedAt
        case isAiSummary
        case aiSummarySourceUpdatedAt
        case recentText
        case queueEpoch
        case queueAuthorityId
        case transportPendingMessageVersion
        case transportPendingMessageEntries
        case failedMessageEntries
        case transportQueueReceipts
        case commandReceipts
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let sessionName = try container.decode(String.self, forKey: .sessionName)
        let serverId = try container.decode(String.self, forKey: .serverId)
        let parentSessionName = try container.decodeIfPresent(String.self, forKey: .parentSessionName)
        let explicitIsSubSession = try container.decodeIfPresent(Bool.self, forKey: .isSubSession)

        self.sessionName = sessionName
        self.serverId = serverId
        self.title = try container.decodeIfPresent(String.self, forKey: .title) ?? sessionName
        self.state = (try? container.decode(WatchSessionState.self, forKey: .state)) ?? .stopped
        self.agentBadge = try container.decodeIfPresent(String.self, forKey: .agentBadge) ?? ""
        self.parentTitle = try container.decodeIfPresent(String.self, forKey: .parentTitle)
        self.parentSessionName = parentSessionName
        self.isSubSession = explicitIsSubSession ?? sessionName.hasPrefix("deck_sub_") || parentSessionName != nil
        self.isPinned = try container.decodeIfPresent(Bool.self, forKey: .isPinned) ?? false
        self.previewText = try container.decodeIfPresent(String.self, forKey: .previewText)
        self.previewUpdatedAt = try container.decodeIfPresent(Double.self, forKey: .previewUpdatedAt)
        self.isAiSummary = (try? container.decodeIfPresent(Bool.self, forKey: .isAiSummary)) ?? nil
        self.aiSummarySourceUpdatedAt = (try? container.decodeIfPresent(Double.self, forKey: .aiSummarySourceUpdatedAt)) ?? nil
        self.recentText = try container.decodeIfPresent([WatchRecentTextRow].self, forKey: .recentText) ?? []
        self.queueEpoch = try container.decodeIfPresent(String.self, forKey: .queueEpoch)
        self.queueAuthorityId = try container.decodeIfPresent(String.self, forKey: .queueAuthorityId)
        self.transportPendingMessageVersion = try container.decodeIfPresent(Double.self, forKey: .transportPendingMessageVersion)
        self.transportPendingMessageEntries = try container.decodeIfPresent([WatchQueueEntry].self, forKey: .transportPendingMessageEntries) ?? []
        self.failedMessageEntries = try container.decodeIfPresent([WatchQueueEntry].self, forKey: .failedMessageEntries) ?? []
        self.transportQueueReceipts = try container.decodeIfPresent([WatchQueueReceipt].self, forKey: .transportQueueReceipts) ?? []
        self.commandReceipts = try container.decodeIfPresent([WatchQueueReceipt].self, forKey: .commandReceipts) ?? []
    }

    var id: String { "\(serverId):\(sessionName)" }

    var latestRecentText: WatchRecentTextRow? {
        (recentText ?? []).sorted { lhs, rhs in
            if lhs.ts == rhs.ts { return lhs.eventId < rhs.eventId }
            return lhs.ts < rhs.ts
        }.last
    }

    var effectivePreviewText: String? {
        if let previewText, !previewText.isEmpty { return previewText }
        return latestRecentText?.text
    }

    var effectivePreviewUpdatedAt: Double? {
        previewUpdatedAt ?? latestRecentText?.ts
    }

    var effectiveIsAiSummary: Bool {
        guard isAiSummary == true,
              let previewText = previewText?.trimmingCharacters(in: .whitespacesAndNewlines),
              !previewText.isEmpty else {
            return false
        }
        return true
    }

    static func mergePreservingAiSummaries(
        _ incoming: [WatchSessionRow],
        aiCandidates: [WatchSessionRow]
    ) -> [WatchSessionRow] {
        var bestById: [String: WatchSessionRow] = [:]
        for candidate in aiCandidates where candidate.effectiveIsAiSummary {
            if let existing = bestById[candidate.id] {
                let candidateTs = candidate.aiSummarySourceUpdatedAt ?? candidate.effectivePreviewUpdatedAt ?? 0
                let existingTs = existing.aiSummarySourceUpdatedAt ?? existing.effectivePreviewUpdatedAt ?? 0
                if candidateTs >= existingTs {
                    bestById[candidate.id] = candidate
                }
            } else {
                bestById[candidate.id] = candidate
            }
        }
        guard !bestById.isEmpty else { return incoming }

        return incoming.map { row in
            if row.effectiveIsAiSummary {
                var normalized = row
                if normalized.aiSummarySourceUpdatedAt == nil {
                    normalized.aiSummarySourceUpdatedAt = row.effectivePreviewUpdatedAt
                }
                return normalized
            }
            guard let aiRow = bestById[row.id],
                  let aiText = aiRow.previewText?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !aiText.isEmpty,
                  let aiSourceTs = aiRow.aiSummarySourceUpdatedAt ?? aiRow.effectivePreviewUpdatedAt else {
                return row
            }
            if let incomingTs = row.effectivePreviewUpdatedAt {
                guard abs(incomingTs - aiSourceTs) <= 2_000 else {
                    return row
                }
            } else {
                let hasIncomingPreview = !(row.effectivePreviewText?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
                if hasIncomingPreview {
                    return row
                }
            }
            var copy = row
            copy.previewText = aiText
            copy.previewUpdatedAt = aiSourceTs
            copy.isAiSummary = true
            copy.aiSummarySourceUpdatedAt = aiSourceTs
            return copy
        }
    }

    static func strippingAiSummaries(
        _ rows: [WatchSessionRow],
        fallbackRawRows: [WatchSessionRow] = []
    ) -> [WatchSessionRow] {
        var rawById: [String: WatchSessionRow] = [:]
        for raw in fallbackRawRows where !raw.effectiveIsAiSummary {
            rawById[raw.id] = raw
        }
        return rows.map { row in
            guard row.isAiSummary == true || row.aiSummarySourceUpdatedAt != nil else {
                return row
            }
            var copy = row
            copy.isAiSummary = nil
            copy.aiSummarySourceUpdatedAt = nil
            if let raw = rawById[row.id] {
                copy.previewText = raw.previewText
                copy.previewUpdatedAt = raw.previewUpdatedAt
            } else {
                copy.previewText = nil
                copy.previewUpdatedAt = nil
            }
            return copy
        }
    }

    var allCommandReceipts: [WatchQueueReceipt] {
        (transportQueueReceipts ?? []) + (commandReceipts ?? [])
    }
}

struct WatchServerListResponse: Codable, Equatable {
    let servers: [WatchServerRow]
}

struct WatchSessionListResponse: Codable, Equatable {
    let serverId: String
    let sessions: [WatchSessionRow]
}

struct WatchGlobalTaskChecklist: Codable, Equatable {
    var total: Int
    var implemented: Int
    var audited: Int

    enum CodingKeys: String, CodingKey {
        case total, implemented, audited
    }

    init(total: Int = 0, implemented: Int = 0, audited: Int = 0) {
        self.total = total
        self.implemented = implemented
        self.audited = audited
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.total = (try? container.decodeIfPresent(Int.self, forKey: .total)) ?? 0
        self.implemented = (try? container.decodeIfPresent(Int.self, forKey: .implemented)) ?? 0
        self.audited = (try? container.decodeIfPresent(Int.self, forKey: .audited)) ?? 0
    }
}

struct WatchGlobalTaskRow: Identifiable, Codable, Equatable {
    let taskId: String
    let serverId: String
    var serverName: String?
    var serverOnline: Bool?
    var title: String
    var status: String
    var round: Int?
    var projectName: String?
    var brainSession: String?
    var brainLabel: String?
    var flags: [String]?
    var checklist: WatchGlobalTaskChecklist?
    var liveSummary: String?
    var isAiSummary: Bool?
    var aiSummarySourceUpdatedAt: Double?
    var updatedAt: Double?
    var isTerminal: Bool?
    var needsAttention: Bool?

    var id: String { "\(serverId):\(taskId)" }

    enum CodingKeys: String, CodingKey {
        case taskId, serverId, serverName, serverOnline, title, status, round, projectName
        case brainSession, brainLabel, flags, checklist, liveSummary, isAiSummary, aiSummarySourceUpdatedAt, updatedAt, isTerminal, needsAttention
    }

    init(
        taskId: String,
        serverId: String,
        serverName: String? = nil,
        serverOnline: Bool? = nil,
        title: String,
        status: String,
        round: Int? = nil,
        projectName: String? = nil,
        brainSession: String? = nil,
        brainLabel: String? = nil,
        flags: [String]? = nil,
        checklist: WatchGlobalTaskChecklist? = nil,
        liveSummary: String? = nil,
        isAiSummary: Bool? = nil,
        aiSummarySourceUpdatedAt: Double? = nil,
        updatedAt: Double? = nil,
        isTerminal: Bool? = nil,
        needsAttention: Bool? = nil
    ) {
        self.taskId = taskId
        self.serverId = serverId
        self.serverName = serverName
        self.serverOnline = serverOnline
        self.title = title
        self.status = status
        self.round = round
        self.projectName = projectName
        self.brainSession = brainSession
        self.brainLabel = brainLabel
        self.flags = flags
        self.checklist = checklist
        self.liveSummary = liveSummary
        self.isAiSummary = isAiSummary
        self.aiSummarySourceUpdatedAt = aiSummarySourceUpdatedAt
        self.updatedAt = updatedAt
        self.isTerminal = isTerminal
        self.needsAttention = needsAttention
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let taskId = try container.decode(String.self, forKey: .taskId)
        let serverId = try container.decode(String.self, forKey: .serverId)
        let rawTitle = (try? container.decodeIfPresent(String.self, forKey: .title)) ?? nil
        let title = rawTitle?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty ?? taskId
        let rawStatus = (try? container.decodeIfPresent(String.self, forKey: .status)) ?? nil
        let status = rawStatus?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty ?? "unknown"

        self.taskId = taskId
        self.serverId = serverId
        self.serverName = (try? container.decodeIfPresent(String.self, forKey: .serverName)) ?? nil
        self.serverOnline = (try? container.decodeIfPresent(Bool.self, forKey: .serverOnline)) ?? nil
        self.title = title
        self.status = status
        self.round = (try? container.decodeIfPresent(Int.self, forKey: .round)) ?? nil
        self.projectName = (try? container.decodeIfPresent(String.self, forKey: .projectName)) ?? nil
        self.brainSession = (try? container.decodeIfPresent(String.self, forKey: .brainSession)) ?? nil
        self.brainLabel = (try? container.decodeIfPresent(String.self, forKey: .brainLabel)) ?? nil
        self.flags = (try? container.decodeIfPresent([String].self, forKey: .flags)) ?? nil
        self.checklist = (try? container.decodeIfPresent(WatchGlobalTaskChecklist.self, forKey: .checklist)) ?? nil
        self.liveSummary = (try? container.decodeIfPresent(String.self, forKey: .liveSummary)) ?? nil
        self.isAiSummary = (try? container.decodeIfPresent(Bool.self, forKey: .isAiSummary)) ?? nil
        self.aiSummarySourceUpdatedAt = (try? container.decodeIfPresent(Double.self, forKey: .aiSummarySourceUpdatedAt)) ?? nil
        self.updatedAt = (try? container.decodeIfPresent(Double.self, forKey: .updatedAt)) ?? nil
        self.isTerminal = (try? container.decodeIfPresent(Bool.self, forKey: .isTerminal)) ?? nil
        self.needsAttention = (try? container.decodeIfPresent(Bool.self, forKey: .needsAttention)) ?? nil
    }

    static func mergePreservingAiSummaries(
        _ incoming: [WatchGlobalTaskRow],
        aiCandidates: [WatchGlobalTaskRow]
    ) -> [WatchGlobalTaskRow] {
        var bestById: [String: WatchGlobalTaskRow] = [:]
        for candidate in aiCandidates where candidate.isAiSummary == true {
            guard let summary = candidate.liveSummary?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !summary.isEmpty else {
                continue
            }
            if let existing = bestById[candidate.id] {
                let candTs = candidate.aiSummarySourceUpdatedAt ?? candidate.updatedAt ?? 0
                let prevTs = existing.aiSummarySourceUpdatedAt ?? existing.updatedAt ?? 0
                if candTs >= prevTs {
                    bestById[candidate.id] = candidate
                }
            } else {
                bestById[candidate.id] = candidate
            }
        }
        guard !bestById.isEmpty else { return incoming }

        return incoming.map { row in
            if row.isAiSummary == true {
                var normalized = row
                if normalized.aiSummarySourceUpdatedAt == nil {
                    normalized.aiSummarySourceUpdatedAt = row.updatedAt
                }
                return normalized
            }
            guard let aiRow = bestById[row.id],
                  let aiSummary = aiRow.liveSummary?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !aiSummary.isEmpty,
                  aiRow.status == row.status,
                  aiRow.round == row.round,
                  let aiSourceTs = aiRow.aiSummarySourceUpdatedAt ?? aiRow.updatedAt,
                  let incomingTs = row.updatedAt,
                  abs(incomingTs - aiSourceTs) <= 2_000 else {
                return row
            }
            var copy = row
            copy.liveSummary = aiSummary
            copy.isAiSummary = true
            copy.aiSummarySourceUpdatedAt = aiSourceTs
            return copy
        }
    }

    static func strippingAiSummaries(
        _ rows: [WatchGlobalTaskRow],
        fallbackRawRows: [WatchGlobalTaskRow] = []
    ) -> [WatchGlobalTaskRow] {
        var rawById: [String: WatchGlobalTaskRow] = [:]
        for raw in fallbackRawRows where raw.isAiSummary != true {
            rawById[raw.id] = raw
        }
        return rows.map { row in
            guard row.isAiSummary == true || row.aiSummarySourceUpdatedAt != nil else {
                return row
            }
            var copy = row
            copy.isAiSummary = nil
            copy.aiSummarySourceUpdatedAt = nil
            if let raw = rawById[row.id] {
                copy.liveSummary = raw.liveSummary
            } else {
                copy.liveSummary = nil
            }
            return copy
        }
    }
}

struct WatchGlobalTaskServerSummary: Codable, Equatable {
    let id: String
    let name: String
    let online: Bool
}

struct WatchGlobalTasksResponse: Codable, Equatable {
    let tasks: [WatchGlobalTaskRow]
    let servers: [WatchGlobalTaskServerSummary]?
    let ts: Double?

    enum CodingKeys: String, CodingKey {
        case tasks, servers, ts
    }

    init(tasks: [WatchGlobalTaskRow], servers: [WatchGlobalTaskServerSummary]? = nil, ts: Double? = nil) {
        self.tasks = tasks
        self.servers = servers
        self.ts = ts
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        var decodedTasks: [WatchGlobalTaskRow] = []
        if var tasksArray = try? container.nestedUnkeyedContainer(forKey: .tasks) {
            while !tasksArray.isAtEnd {
                if let row = try? tasksArray.decode(WatchGlobalTaskRow.self) {
                    decodedTasks.append(row)
                } else {
                    _ = try? tasksArray.decode(JSONValue.self)
                }
            }
        }
        self.tasks = decodedTasks
        self.servers = (try? container.decodeIfPresent([WatchGlobalTaskServerSummary].self, forKey: .servers)) ?? nil
        self.ts = (try? container.decodeIfPresent(Double.self, forKey: .ts)) ?? nil
    }
}

private extension String {
    var nilIfEmpty: String? {
        isEmpty ? nil : self
    }
}

enum JSONValue: Codable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let string = try? container.decode(String.self) {
            self = .string(string)
        } else if let bool = try? container.decode(Bool.self) {
            self = .bool(bool)
        } else if let number = try? container.decode(Double.self) {
            self = .number(number)
        } else if let object = try? container.decode([String: JSONValue].self) {
            self = .object(object)
        } else if let array = try? container.decode([JSONValue].self) {
            self = .array(array)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let value):
            try container.encode(value)
        case .number(let value):
            try container.encode(value)
        case .bool(let value):
            try container.encode(value)
        case .object(let value):
            try container.encode(value)
        case .array(let value):
            try container.encode(value)
        case .null:
            try container.encodeNil()
        }
    }

    var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    var objectValue: [String: JSONValue]? {
        if case .object(let value) = self { return value }
        return nil
    }
}

struct WatchTimelineEvent: Identifiable, Codable, Equatable {
    let eventId: String
    let sessionId: String
    let ts: Double
    let type: String
    let payload: JSONValue?

    var id: String { eventId }

    var text: String? {
        payload?.objectValue?["text"]?.stringValue
    }

    var commandId: String? {
        payload?.objectValue?["commandId"]?.stringValue
            ?? payload?.objectValue?["clientMessageId"]?.stringValue
    }
}

struct WatchHistoryResponse: Equatable {
    let sessionName: String
    let epoch: Double?
    let events: [WatchTimelineEvent]
    let hasMore: Bool
    let nextCursor: Double?
}

extension WatchHistoryResponse: Decodable {
    enum CodingKeys: String, CodingKey {
        case sessionName, epoch, events, hasMore, nextCursor, earliestTs, legacyBeforeTs
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionName = try container.decode(String.self, forKey: .sessionName)
        epoch = try container.decodeIfPresent(Double.self, forKey: .epoch)
        hasMore = (try? container.decode(Bool.self, forKey: .hasMore)) ?? false
        let rawCursor = try? container.decodeIfPresent(JSONValue.self, forKey: .nextCursor)
        let decodedCursor: Double?
        switch rawCursor {
        case .number(let value) where value.isFinite:
            decodedCursor = value
        case .object(let obj):
            if case .number(let ts) = obj["ts"], ts.isFinite {
                decodedCursor = ts
            } else if case .string(let tsStr) = obj["ts"], let ts = Double(tsStr), ts.isFinite {
                decodedCursor = ts
            } else {
                decodedCursor = nil
            }
        case .string(let value):
            if let parsed = Double(value), parsed.isFinite {
                decodedCursor = parsed
            } else {
                decodedCursor = nil
            }
        default:
            decodedCursor = nil
        }
        let legacyBeforeTs = try? container.decodeIfPresent(Double.self, forKey: .legacyBeforeTs)
        let earliestTs = try? container.decodeIfPresent(Double.self, forKey: .earliestTs)
        nextCursor = decodedCursor ?? (hasMore ? (legacyBeforeTs ?? earliestTs) : nil)
        // Lenient event decoding — skip individual events that fail to decode
        var eventsArray = try container.nestedUnkeyedContainer(forKey: .events)
        var decoded: [WatchTimelineEvent] = []
        while !eventsArray.isAtEnd {
            if let event = try? eventsArray.decode(WatchTimelineEvent.self) {
                decoded.append(event)
            } else {
                // skip malformed event
                _ = try? eventsArray.decode(JSONValue.self)
            }
        }
        events = decoded
    }
}

struct WatchApplicationContext: Codable, Equatable {
    var v: Int
    var generatedAt: Double?
    var currentServerId: String?
    var servers: [WatchServerRow]
    var sessions: [WatchSessionRow]
    var tasks: [WatchGlobalTaskRow]?
    var aiSummaryEnabled: Bool?
    var snapshotStatus: SnapshotStatus
    var apiKey: String?

    enum CodingKeys: String, CodingKey {
        case v, generatedAt, currentServerId, servers, sessions, tasks, aiSummaryEnabled, snapshotStatus, apiKey
    }

    init(
        v: Int,
        generatedAt: Double?,
        currentServerId: String?,
        servers: [WatchServerRow],
        sessions: [WatchSessionRow],
        tasks: [WatchGlobalTaskRow]? = nil,
        aiSummaryEnabled: Bool? = nil,
        snapshotStatus: SnapshotStatus,
        apiKey: String?
    ) {
        self.v = v
        self.generatedAt = generatedAt
        self.currentServerId = currentServerId
        self.servers = servers
        self.sessions = sessions
        self.tasks = tasks
        self.aiSummaryEnabled = aiSummaryEnabled
        self.snapshotStatus = snapshotStatus
        self.apiKey = apiKey
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.v = (try? container.decodeIfPresent(Int.self, forKey: .v)) ?? 1
        self.generatedAt = (try? container.decodeIfPresent(Double.self, forKey: .generatedAt)) ?? nil
        self.currentServerId = (try? container.decodeIfPresent(String.self, forKey: .currentServerId)) ?? nil
        self.servers = (try? container.decodeIfPresent([WatchServerRow].self, forKey: .servers)) ?? []
        self.sessions = (try? container.decodeIfPresent([WatchSessionRow].self, forKey: .sessions)) ?? []
        self.tasks = (try? container.decodeIfPresent([WatchGlobalTaskRow].self, forKey: .tasks)) ?? nil
        self.aiSummaryEnabled = (try? container.decodeIfPresent(Bool.self, forKey: .aiSummaryEnabled)) ?? nil
        self.snapshotStatus = (try? container.decodeIfPresent(SnapshotStatus.self, forKey: .snapshotStatus)) ?? .stale
        self.apiKey = (try? container.decodeIfPresent(String.self, forKey: .apiKey)) ?? nil
    }

    static let empty = WatchApplicationContext(
        v: 1,
        generatedAt: nil,
        currentServerId: nil,
        servers: [],
        sessions: [],
        tasks: nil,
        aiSummaryEnabled: nil,
        snapshotStatus: .stale,
        apiKey: nil
    )

    var isAccountResetContext: Bool {
        apiKey == nil
            && currentServerId == nil
            && servers.isEmpty
            && sessions.isEmpty
            && (tasks?.isEmpty ?? true)
    }
}

struct WatchRoute: Codable, Equatable, Hashable, Identifiable {
    var serverId: String
    var sessionName: String
    var title: String?

    var id: String { "\(serverId):\(sessionName)" }
}

struct WatchControlMessage: Codable, Equatable {
    var action: String
    var serverId: String?
}

struct WatchNotificationPayload: Codable, Equatable {
    var serverId: String
    var session: String
    var type: String
    var sessionName: String?

    enum CodingKeys: String, CodingKey {
        case serverId
        case session
        case type
        case sessionName
    }

    init(serverId: String, session: String, type: String, sessionName: String? = nil) {
        self.serverId = serverId
        self.session = session
        self.type = type
        self.sessionName = sessionName
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let serverId = try container.decode(String.self, forKey: .serverId)
        let type = try container.decode(String.self, forKey: .type)
        let session = try container.decodeIfPresent(String.self, forKey: .session)
            ?? container.decode(String.self, forKey: .sessionName)
        let alias = try container.decodeIfPresent(String.self, forKey: .sessionName)

        self.init(serverId: serverId, session: session, type: type, sessionName: alias)
    }
}

struct WatchMessagePreview: Equatable {
    let text: String
    let isTruncated: Bool
    let totalCharacters: Int
}

struct WatchConversationItem: Identifiable, Equatable {
    static let timelinePreviewMaxChars = 320
    static let timelinePreviewMaxLines = 10
    static let fullTextChunkMaxChars = 400

    let eventId: String
    let sessionId: String
    let ts: Double
    let type: String
    let text: String
    let isWarmCache: Bool
    /// True while the message is awaiting daemon confirmation (optimistic bubble).
    var isPending: Bool = false
    /// True when the send has failed (HTTP error, auth expired, etc.).
    var isFailed: Bool = false
    /// Present for optimistic user messages so later real echoes can reconcile
    /// by commandId instead of text (agent may normalize the prompt).
    var commandId: String?
    /// Failure reason shown as a small subtitle under a failed bubble.
    var failureReason: String?

    var id: String { eventId }
    var isUser: Bool { type == "user.message" }

    func timelinePreview(
        maxChars: Int = WatchConversationItem.timelinePreviewMaxChars,
        maxLines: Int = WatchConversationItem.timelinePreviewMaxLines
    ) -> WatchMessagePreview {
        let total = text.count
        guard maxChars > 0, maxLines > 0 else {
            return WatchMessagePreview(text: "", isTruncated: !text.isEmpty, totalCharacters: total)
        }

        let lines = text.split(separator: "\n", maxSplits: maxLines, omittingEmptySubsequences: false)
        let truncatedByLines = lines.count > maxLines
        let lineBounded = truncatedByLines ? lines.prefix(maxLines).joined(separator: "\n") : text

        if !truncatedByLines && lineBounded.count <= maxChars {
            return WatchMessagePreview(text: text, isTruncated: false, totalCharacters: total)
        }

        var snippet: String
        if lineBounded.count > maxChars {
            let cutoff = lineBounded.index(lineBounded.startIndex, offsetBy: maxChars)
            let rawPrefix = lineBounded[..<cutoff]
            let minBoundary = maxChars / 2
            if let breakIdx = rawPrefix.lastIndex(where: { $0.isWhitespace || $0.isNewline }),
               rawPrefix.distance(from: rawPrefix.startIndex, to: breakIdx) >= minBoundary {
                snippet = String(rawPrefix[..<breakIdx])
            } else {
                snippet = String(rawPrefix)
            }
        } else {
            snippet = lineBounded
        }

        while let last = snippet.last, last.isWhitespace || last.isNewline {
            snippet.removeLast()
        }
        return WatchMessagePreview(text: "\(snippet)…", isTruncated: true, totalCharacters: total)
    }

    var fullTextChunks: [String] {
        Self.chunkTextForDisplay(text, maxChunkChars: Self.fullTextChunkMaxChars)
    }

    static func chunkTextForDisplay(
        _ text: String,
        maxChunkChars: Int = WatchConversationItem.fullTextChunkMaxChars
    ) -> [String] {
        guard !text.isEmpty else { return [] }
        let limit = max(1, maxChunkChars)

        var chunks: [String] = []
        var start = text.startIndex

        while start < text.endIndex {
            let windowEnd = text.index(start, offsetBy: limit, limitedBy: text.endIndex) ?? text.endIndex
            if windowEnd == text.endIndex {
                chunks.append(String(text[start..<windowEnd]))
                break
            }

            let window = text[start..<windowEnd]
            var split = windowEnd
            let minOffset = limit / 2

            if let newlineIdx = window.lastIndex(where: { $0.isNewline }) {
                let candidate = text.index(after: newlineIdx)
                if window.distance(from: start, to: candidate) > minOffset {
                    split = candidate
                }
            }
            if split == windowEnd, let wsIdx = window.lastIndex(where: { $0.isWhitespace }) {
                let candidate = text.index(after: wsIdx)
                if window.distance(from: start, to: candidate) > minOffset {
                    split = candidate
                }
            }
            if split <= start {
                split = windowEnd
            }

            chunks.append(String(text[start..<split]))
            start = split
        }

        return chunks
    }

    static func fromRecentText(_ row: WatchRecentTextRow, sessionId: String) -> WatchConversationItem? {
        guard row.type == "user.message" || row.type == "assistant.text" else { return nil }
        let trimmed = row.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return WatchConversationItem(
            eventId: row.eventId,
            sessionId: sessionId,
            ts: row.ts,
            type: row.type,
            text: row.text,
            isWarmCache: true
        )
    }

    static func fromTimelineEvent(_ event: WatchTimelineEvent) -> WatchConversationItem? {
        guard event.type == "user.message" || event.type == "assistant.text" else { return nil }
        guard let rawText = event.text else { return nil }
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return WatchConversationItem(
            eventId: event.eventId,
            sessionId: event.sessionId,
            ts: event.ts,
            type: event.type,
            text: rawText,
            isWarmCache: false,
            commandId: event.commandId
        )
    }

    /// Optimistic user.message injected when the user taps Send, before the
    /// daemon round-trip confirms delivery. The eventId is prefixed so merge()
    /// can distinguish it from real events; commandId lets a later echo (with
    /// payload.commandId / payload.clientMessageId) replace it in place.
    static func optimisticSend(sessionId: String, text: String, commandId: String) -> WatchConversationItem {
        return WatchConversationItem(
            eventId: "optimistic:\(sessionId):\(commandId)",
            sessionId: sessionId,
            ts: Date().timeIntervalSince1970 * 1000,
            type: "user.message",
            text: text,
            isWarmCache: false,
            isPending: true,
            isFailed: false,
            commandId: commandId
        )
    }

    static func merge(existing: [WatchConversationItem], incoming: [WatchConversationItem]) -> [WatchConversationItem] {
        // Extract any live optimistic bubbles from `existing` so real echoes
        // arriving in `incoming` can cancel them by commandId rather than
        // leaving a ghost "sending" row next to the confirmed message.
        var incomingCommandIds = Set<String>()
        for item in incoming {
            if let cmd = item.commandId, !cmd.isEmpty {
                incomingCommandIds.insert(cmd)
            }
        }

        var byId: [String: WatchConversationItem] = [:]
        for item in existing + incoming {
            // A real event for this commandId arrived → drop the optimistic
            // sibling regardless of eventId (they have different eventIds by
            // construction: "optimistic:<id>" vs. daemon-emitted id).
            if item.isPending, let cmd = item.commandId, incomingCommandIds.contains(cmd) {
                continue
            }
            if let current = byId[item.eventId] {
                if current.isWarmCache && !item.isWarmCache {
                    byId[item.eventId] = item
                } else if current.isWarmCache == item.isWarmCache {
                    byId[item.eventId] = item.ts >= current.ts ? item : current
                }
            } else {
                byId[item.eventId] = item
            }
        }

        // Fallback: match optimistic bubbles to real echoes by (text, user
        // type) within a 5-second window. Handles older daemons that don't
        // emit payload.commandId yet.
        let dedupWindow: Double = 5_000
        var trimmedReal: [(text: String, ts: Double)] = []
        for item in byId.values where !item.isPending && item.isUser && !item.isFailed {
            trimmedReal.append((item.text.trimmingCharacters(in: .whitespacesAndNewlines), item.ts))
        }
        let staleOptimistic: [String] = byId.compactMap { key, value in
            guard value.isPending else { return nil }
            let trimmed = value.text.trimmingCharacters(in: .whitespacesAndNewlines)
            let matched = trimmedReal.contains { real in
                real.text == trimmed && abs(real.ts - value.ts) < dedupWindow
            }
            return matched ? key : nil
        }
        for key in staleOptimistic { byId.removeValue(forKey: key) }

        return byId.values.sorted { lhs, rhs in
            if lhs.ts == rhs.ts { return lhs.eventId < rhs.eventId }
            return lhs.ts < rhs.ts
        }
    }
}

struct WatchHistoryViewState: Equatable {
    var items: [WatchConversationItem] = []
    var hasMore = false
    var nextCursor: Double?
    var isLoading = false
    var isLoadingOlder = false
    var loadedOnce = false
    var errorMessage: String?
}

struct WatchScopedCachePayload<Payload: Codable>: Codable {
    let scopeKey: String
    let payload: Payload
}

/// Serializes disk cache writes and reset wipes across account transitions so
/// stale pre-reset cache rows can never hydrate after an account switch or sign-out.
final class WatchDiskCacheCoordinator: @unchecked Sendable {
    private let lock = NSLock()
    private let cacheQueue = DispatchQueue(label: "imcodes.watch.cacheQueue", qos: .utility)
    private var currentEpoch: UInt64 = 0
    private var queuedResetSeq: UInt64 = 0
    private var completedResetSeq: UInt64 = 0
    private var activeScopeKey: String? = nil

    static func scopeFingerprint(for credential: String?) -> String? {
        guard let trimmed = credential?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        var h1: UInt64 = 0xcbf29ce484222325
        var h2: UInt64 = 0x9e3779b97f4a7c15
        for byte in trimmed.utf8 {
            h1 ^= UInt64(byte)
            h1 &*= 0x100000001b3
            h2 ^= UInt64(byte) &+ 0x517cc1b727220a95
            h2 = (h2 << 13) | (h2 >> 51)
            h2 &*= 0xbf58476d1ce4e5b9
        }
        return String(format: "%016llx%016llx", h1, h2)
    }

    var epoch: UInt64 {
        lock.lock()
        let val = currentEpoch
        lock.unlock()
        return val
    }

    var scopeKey: String? {
        lock.lock()
        let val = activeScopeKey
        lock.unlock()
        return val
    }

    var hasPendingResetBarrier: Bool {
        lock.lock()
        let pending = completedResetSeq < queuedResetSeq
        lock.unlock()
        return pending
    }

    func setActiveScopeKey(_ scopeKey: String?) {
        lock.lock()
        activeScopeKey = scopeKey
        lock.unlock()
    }

    @discardableResult
    func beginAccountReset(nextScopeKey: String? = nil, wipe: @Sendable @escaping () -> Void) -> UInt64 {
        lock.lock()
        currentEpoch &+= 1
        let resetEpoch = currentEpoch
        queuedResetSeq &+= 1
        let resetSeq = queuedResetSeq
        activeScopeKey = nextScopeKey
        lock.unlock()

        // Unconditional reset wipe on the serial cache queue: never gate reset wipes on
        // currentEpoch so consecutive resets always drain older scope files before reopening reads.
        cacheQueue.async { [weak self] in
            wipe()
            guard let self else { return }
            self.lock.lock()
            if resetSeq > self.completedResetSeq {
                self.completedResetSeq = resetSeq
            }
            self.lock.unlock()
        }
        return resetEpoch
    }

    func canReadCache(epoch expectedEpoch: UInt64, expectedScopeKey: String?) -> Bool {
        lock.lock()
        let ok = currentEpoch == expectedEpoch
            && completedResetSeq >= queuedResetSeq
            && activeScopeKey != nil
            && activeScopeKey == expectedScopeKey
        lock.unlock()
        return ok
    }

    func canCommitWrite(epoch expectedEpoch: UInt64, scopeKey: String?) -> Bool {
        lock.lock()
        let ok = currentEpoch == expectedEpoch
            && activeScopeKey != nil
            && activeScopeKey == scopeKey
        lock.unlock()
        return ok
    }

    func enqueueWrite(epoch expectedEpoch: UInt64, scopeKey: String?, write: @Sendable @escaping () -> Void) {
        cacheQueue.async { [weak self] in
            guard let self, self.canCommitWrite(epoch: expectedEpoch, scopeKey: scopeKey) else { return }
            write()
        }
    }

    func encodeScopedPayload<Payload: Codable>(_ payload: Payload, scopeKey: String) -> Data? {
        try? JSONEncoder().encode(WatchScopedCachePayload(scopeKey: scopeKey, payload: payload))
    }

    func decodeScopedPayload<Payload: Codable>(
        _ type: Payload.Type,
        from data: Data,
        epoch expectedEpoch: UInt64,
        expectedScopeKey: String?
    ) -> Payload? {
        guard canReadCache(epoch: expectedEpoch, expectedScopeKey: expectedScopeKey),
              let expectedScopeKey,
              let envelope = try? JSONDecoder().decode(WatchScopedCachePayload<Payload>.self, from: data),
              envelope.scopeKey == expectedScopeKey else {
            return nil
        }
        return envelope.payload
    }

    func enqueueBarrierBlockForTesting(_ block: @Sendable @escaping () -> Void) {
        cacheQueue.async(execute: block)
    }

    func waitForIdleForTesting() {
        cacheQueue.sync {}
    }
}
