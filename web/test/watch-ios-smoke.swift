import Dispatch
import Foundation

@main
struct WatchIOSSmoke {
    static func assertCondition(_ condition: @autoclosure () -> Bool, _ message: String) {
        if !condition() {
            fputs("Assertion failed: \(message)\n", stderr)
            exit(1)
        }
    }

    static func main() throws {
        let decoder = JSONDecoder()

        let canonicalPayload = """
        {"serverId":"srv-1","session":"deck_sub_alpha","type":"session.notification"}
        """.data(using: .utf8)!
        let canonical = try decoder.decode(WatchNotificationPayload.self, from: canonicalPayload)
        assertCondition(canonical.serverId == "srv-1", "serverId should decode from canonical payload")
        assertCondition(canonical.session == "deck_sub_alpha", "`session` field should be preserved")

        let aliasPayload = """
        {"serverId":"srv-2","sessionName":"deck_sub_beta","type":"session.idle"}
        """.data(using: .utf8)!
        let alias = try decoder.decode(WatchNotificationPayload.self, from: aliasPayload)
        assertCondition(alias.session == "deck_sub_beta", "`sessionName` alias should decode into session")

        let sessionListPayload = """
        {
          "serverId":"srv-1",
          "sessions":[
            {
              "serverId":"srv-1",
              "sessionName":"deck_proj_brain",
              "title":"Main",
              "state":"working",
              "agentBadge":"cc",
              "isSubSession":false,
              "previewText":"latest",
              "previewUpdatedAt":100,
              "recentText":[
                {"eventId":"e1","type":"user.message","text":"Yes","ts":90},
                {"eventId":"e2","type":"assistant.text","text":"Continue","ts":100}
              ]
            }
          ]
        }
        """.data(using: .utf8)!
        let sessionList = try decoder.decode(WatchSessionListResponse.self, from: sessionListPayload)
        assertCondition(sessionList.serverId == "srv-1", "session list should decode serverId")
        assertCondition(sessionList.sessions.count == 1, "session list should decode rows")
        assertCondition(sessionList.sessions[0].latestRecentText?.eventId == "e2", "latest recent text should be newest row")
        assertCondition(sessionList.sessions[0].effectivePreviewText == "latest", "preview text should win over fallback recent text")

        let legacySessionPayload = """
        {
          "serverId":"srv-1",
          "sessions":[
            {
              "serverId":"srv-1",
              "sessionName":"deck_sub_legacy",
              "title":"Legacy Worker",
              "state":"working",
              "parentSessionName":"deck_proj_brain"
            }
          ]
        }
        """.data(using: .utf8)!
        let legacySessions = try decoder.decode(WatchSessionListResponse.self, from: legacySessionPayload)
        assertCondition(legacySessions.sessions.count == 1, "legacy session list should decode one row")
        assertCondition(legacySessions.sessions[0].isSubSession, "legacy deck_sub_ rows should infer sub-session status")
        assertCondition(legacySessions.sessions[0].agentBadge.isEmpty, "legacy rows should default missing agentBadge to empty string")
        assertCondition((legacySessions.sessions[0].recentText ?? []).isEmpty, "legacy rows should default missing recentText to empty array")
        assertCondition(legacySessions.sessions[0].isPinned == false, "legacy rows should default missing isPinned to false")

        let serverRequest = try WatchRestClient.makeServersRequest(
            baseUrl: URL(string: "https://example.test")!,
            apiKey: "watch-token"
        )
        assertCondition(serverRequest.url?.absoluteString == "https://example.test/api/watch/servers", "server list URL should be correct")
        assertCondition(serverRequest.value(forHTTPHeaderField: "Authorization") == "Bearer watch-token", "server list auth header should be set")

        let sessionsRequest = try WatchRestClient.makeSessionsRequest(
            baseUrl: URL(string: "https://example.test")!,
            serverId: "srv-3",
            apiKey: "watch-token"
        )
        assertCondition(sessionsRequest.url?.absoluteString == "https://example.test/api/watch/sessions?serverId=srv-3", "session list URL should include serverId query")

        let historyRequest = try WatchRestClient.makeHistoryRequest(
            baseUrl: URL(string: "https://example.test")!,
            serverId: "srv-3",
            sessionName: "deck_sub_gamma",
            apiKey: "watch-token",
            limit: 50,
            beforeTs: 1234
        )
        assertCondition(historyRequest.url?.absoluteString == "https://example.test/api/server/srv-3/timeline/history?sessionName=deck_sub_gamma&limit=50&beforeTs=1234", "history URL should include canonical pagination params")

        let sendRequest = try WatchRestClient.makeRequest(
            baseUrl: URL(string: "https://example.test")!,
            serverId: "srv-3",
            sessionName: "deck_sub_gamma",
            text: "hello",
            apiKey: "watch-token",
            commandId: "cmd-123"
        )
        assertCondition(sendRequest.url?.absoluteString == "https://example.test/api/server/srv-3/session/send", "request URL should target session send endpoint")
        assertCondition(sendRequest.value(forHTTPHeaderField: "Authorization") == "Bearer watch-token", "Authorization header should be set")
        let body = try JSONSerialization.jsonObject(with: sendRequest.httpBody ?? Data(), options: []) as? [String: Any]
        assertCondition(body?["commandId"] as? String == "cmd-123", "commandId should be serialized in request body")
        assertCondition(body?["sessionName"] as? String == "deck_sub_gamma", "sessionName should be serialized in request body")

        let historyPayload = """
        {
          "sessionName":"deck_proj_brain",
          "epoch":7,
          "hasMore":true,
          "nextCursor":100,
          "events":[
            {"eventId":"e1","sessionId":"deck_proj_brain","ts":100,"type":"user.message","payload":{"text":"old"}},
            {"eventId":"e2","sessionId":"deck_proj_brain","ts":200,"type":"assistant.text","payload":{"text":"new"}},
            {"eventId":"e3","sessionId":"deck_proj_brain","ts":210,"type":"tool.call","payload":{"text":"ignore"}}
          ]
        }
        """.data(using: .utf8)!
        let history = try decoder.decode(WatchHistoryResponse.self, from: historyPayload)
        assertCondition(history.events[0].eventId == "e1", "history should preserve canonical event ids")
        assertCondition(history.nextCursor == 100, "history should decode nextCursor")

        let warmItems = sessionList.sessions[0].recentText?.compactMap { WatchConversationItem.fromRecentText($0, sessionId: "deck_proj_brain") } ?? []
        let canonicalItems = history.events.compactMap(WatchConversationItem.fromTimelineEvent)
        let merged = WatchConversationItem.merge(existing: warmItems, incoming: canonicalItems)
        assertCondition(merged.map(\.eventId) == ["e1", "e2"], "merge should dedupe by canonical eventId and ignore unsupported event types")
        assertCondition(merged[0].isUser && !merged[1].isUser, "bubble mapping should keep user on the right and assistant on the left")
        assertCondition(merged[0].text == "old" && merged[1].text == "new", "canonical history should replace warm cache text on duplicate ids")

        let olderItems = [WatchConversationItem(eventId: "e0", sessionId: "deck_proj_brain", ts: 50, type: "assistant.text", text: "earliest", isWarmCache: false)]
        let prepended = WatchConversationItem.merge(existing: merged, incoming: olderItems)
        assertCondition(prepended.map(\.eventId) == ["e0", "e1", "e2"], "older page merge should prepend in ts order")

        // Preview truncation & paragraph chunking checks
        let shortItem = WatchConversationItem(eventId: "short", sessionId: "deck_proj_brain", ts: 1, type: "assistant.text", text: "Short reply", isWarmCache: false)
        let shortPreview = shortItem.timelinePreview()
        assertCondition(!shortPreview.isTruncated && shortPreview.text == "Short reply", "short message must not truncate")

        let manyLines = (1...15).map { "Line \($0)" }.joined(separator: "\n")
        let lineBoundedItem = WatchConversationItem(eventId: "lines", sessionId: "deck_proj_brain", ts: 2, type: "assistant.text", text: manyLines, isWarmCache: false)
        let linePreview = lineBoundedItem.timelinePreview()
        assertCondition(linePreview.isTruncated && linePreview.text.hasSuffix("…"), "line-heavy message should collapse cleanly")
        assertCondition(linePreview.text.split(separator: "\n").count <= WatchConversationItem.timelinePreviewMaxLines, "collapsed preview must respect max lines")

        let longWords = String(repeating: "alpha beta gamma ", count: 60)
        let longItem = WatchConversationItem(eventId: "long", sessionId: "deck_proj_brain", ts: 3, type: "assistant.text", text: longWords, isWarmCache: false)
        let longPreview = longItem.timelinePreview()
        assertCondition(longPreview.isTruncated && longPreview.totalCharacters == longWords.count, "long message preview should record total characters and truncate")
        assertCondition(longPreview.text.count <= WatchConversationItem.timelinePreviewMaxChars + 1, "long message preview must respect char cap")

        let cjkNoSpaces = String(repeating: "测试无空格长文本", count: 140)
        let cjkChunks = WatchConversationItem.chunkTextForDisplay(cjkNoSpaces, maxChunkChars: 100)
        assertCondition(cjkChunks.count > 1 && cjkChunks.allSatisfy { $0.count <= 100 } && cjkChunks.joined() == cjkNoSpaces, "CJK no-space text must split cleanly without data loss")

        let asciiNoSpaces = String(repeating: "A", count: 400) + "\n\n" + "B"
        let exactBoundaryChunks = WatchConversationItem.chunkTextForDisplay(asciiNoSpaces, maxChunkChars: 400)
        assertCondition(exactBoundaryChunks.allSatisfy { $0.count <= 400 } && exactBoundaryChunks.joined() == asciiNoSpaces, "400 A + double newline + B must preserve consecutive newlines losslessly")

        let formattedCode = "\n  func demo() {\n    let a = \"one two three four\"\n\n    return a\n  }\n" + String(repeating: "    // indented comment line with spaces\n", count: 20)
        let codeChunks = WatchConversationItem.chunkTextForDisplay(formattedCode, maxChunkChars: 120)
        assertCondition(codeChunks.count > 1 && codeChunks.allSatisfy { $0.count <= 120 } && codeChunks.joined() == formattedCode, "formatted code with leading newlines, spaces, and blank lines must round-trip losslessly")

        let singleLineLarge = String(repeating: "X", count: 12_000)
        let singleLineChunks = WatchConversationItem.chunkTextForDisplay(singleLineLarge, maxChunkChars: 400)
        assertCondition(singleLineChunks.count == 30 && singleLineChunks.allSatisfy { $0.count == 400 } && singleLineChunks.joined() == singleLineLarge, "long single-line ASCII must split linearly in bounded chunks")

        assertCondition(WatchConversationItem.chunkTextForDisplay("", maxChunkChars: 400).isEmpty, "empty text must produce zero chunks")
        let wsOnly = "   \n\n  "
        let wsChunks = WatchConversationItem.chunkTextForDisplay(wsOnly, maxChunkChars: 4)
        assertCondition(wsChunks.allSatisfy { $0.count <= 4 } && wsChunks.joined() == wsOnly, "whitespace-only text must preserve all whitespace characters")

        // Pro AI summary WatchApplicationContext decoding, legacy fallback, and REST freshness preservation
        let aiContextPayload = """
        {
          "v": 1,
          "snapshotStatus": "fresh",
          "generatedAt": 5000,
          "currentServerId": "srv-1",
          "servers": [],
          "sessions": [
            {
              "serverId": "srv-1",
              "sessionName": "deck_ai_main",
              "title": "AI Main",
              "state": "working",
              "agentBadge": "cc",
              "isSubSession": false,
              "previewText": "AI summary for session",
              "previewUpdatedAt": 10000,
              "isAiSummary": true
            }
          ],
          "tasks": [
            {
              "taskId": "tsk_ai_1",
              "serverId": "srv-1",
              "title": "AI Task",
              "status": "working",
              "round": 2,
              "liveSummary": "AI summary for task",
              "isAiSummary": true,
              "updatedAt": 20000
            }
          ],
          "aiSummaryEnabled": true,
          "apiKey": null
        }
        """.data(using: .utf8)!
        let aiContext = try decoder.decode(WatchApplicationContext.self, from: aiContextPayload)
        assertCondition(aiContext.aiSummaryEnabled == true, "aiSummaryEnabled=true should decode")
        assertCondition(aiContext.sessions.count == 1 && aiContext.sessions[0].effectiveIsAiSummary, "AI session preview should decode isAiSummary=true")
        assertCondition(aiContext.tasks?.count == 1 && aiContext.tasks?[0].isAiSummary == true, "AI task should decode tasks and isAiSummary=true")

        let legacyContextPayload = """
        {
          "v": 1,
          "snapshotStatus": "fresh",
          "servers": [],
          "sessions": [
            {
              "serverId": "srv-1",
              "sessionName": "deck_legacy_main",
              "title": "Legacy Main",
              "state": "idle",
              "agentBadge": "cx",
              "isSubSession": false,
              "previewText": "Plain preview",
              "previewUpdatedAt": 9000
            }
          ]
        }
        """.data(using: .utf8)!
        let legacyContext = try decoder.decode(WatchApplicationContext.self, from: legacyContextPayload)
        assertCondition(legacyContext.tasks == nil, "legacy context omitting tasks should decode nil")
        assertCondition(legacyContext.aiSummaryEnabled == nil, "legacy context omitting aiSummaryEnabled should decode nil")
        assertCondition(legacyContext.sessions[0].isAiSummary == nil && !legacyContext.sessions[0].effectiveIsAiSummary, "legacy session omitting isAiSummary should decode false/nil")

        let restSessionsSameTs = [
            try decoder.decode(WatchSessionRow.self, from: """
            {
              "serverId": "srv-1",
              "sessionName": "deck_ai_main",
              "title": "AI Main",
              "state": "working",
              "agentBadge": "cc",
              "isSubSession": false,
              "previewText": "Raw noisy server message",
              "previewUpdatedAt": 10000
            }
            """.data(using: .utf8)!)
        ]
        let mergedSameSessions = WatchSessionRow.mergePreservingAiSummaries(restSessionsSameTs, aiCandidates: aiContext.sessions)
        assertCondition(mergedSameSessions[0].previewText == "AI summary for session" && mergedSameSessions[0].effectiveIsAiSummary, "matching timestamp REST poll should preserve Pro AI session summary")

        let restSessionsNewerTs = [
            try decoder.decode(WatchSessionRow.self, from: """
            {
              "serverId": "srv-1",
              "sessionName": "deck_ai_main",
              "title": "AI Main",
              "state": "idle",
              "agentBadge": "cc",
              "isSubSession": false,
              "previewText": "Brand new user reply",
              "previewUpdatedAt": 25000
            }
            """.data(using: .utf8)!)
        ]
        let mergedNewerSessions = WatchSessionRow.mergePreservingAiSummaries(restSessionsNewerTs, aiCandidates: aiContext.sessions)
        assertCondition(mergedNewerSessions[0].previewText == "Brand new user reply" && !mergedNewerSessions[0].effectiveIsAiSummary, "newer timestamp REST poll must replace stale AI session summary")

        let restTasksSameSource = [
            WatchGlobalTaskRow(
                taskId: "tsk_ai_1",
                serverId: "srv-1",
                title: "AI Task",
                status: "working",
                round: 2,
                liveSummary: "Raw noisy backend summary",
                updatedAt: 20500
            )
        ]
        let mergedSameTasks = WatchGlobalTaskRow.mergePreservingAiSummaries(restTasksSameSource, aiCandidates: aiContext.tasks ?? [])
        assertCondition(mergedSameTasks[0].liveSummary == "AI summary for task" && mergedSameTasks[0].isAiSummary == true, "matching round/status/ts REST poll should preserve Pro AI task summary")

        let restTasksNewRound = [
            WatchGlobalTaskRow(
                taskId: "tsk_ai_1",
                serverId: "srv-1",
                title: "AI Task",
                status: "in_audit",
                round: 3,
                liveSummary: "Round 3 raw audit summary",
                updatedAt: 21000
            )
        ]
        let mergedNewRoundTasks = WatchGlobalTaskRow.mergePreservingAiSummaries(restTasksNewRound, aiCandidates: aiContext.tasks ?? [])
        assertCondition(mergedNewRoundTasks[0].liveSummary == "Round 3 raw audit summary" && mergedNewRoundTasks[0].isAiSummary == nil, "changed status/round REST poll must clear stale AI task summary")

        // Same status + round, progressive REST updates: anchored aiSummarySourceUpdatedAt (20000) prevents drift past tolerance
        let restTasksWithinTolerance = [
            WatchGlobalTaskRow(
                taskId: "tsk_ai_1",
                serverId: "srv-1",
                title: "AI Task",
                status: "working",
                round: 2,
                liveSummary: "Step 1 raw",
                updatedAt: 21500
            )
        ]
        let mergedAnchoredTasks = WatchGlobalTaskRow.mergePreservingAiSummaries(restTasksWithinTolerance, aiCandidates: aiContext.tasks ?? [])
        assertCondition(mergedAnchoredTasks[0].isAiSummary == true && mergedAnchoredTasks[0].aiSummarySourceUpdatedAt == 20000, "first REST within 2s preserves AI while pinning original aiSummarySourceUpdatedAt")
        let restTasksDriftedForward = [
            WatchGlobalTaskRow(
                taskId: "tsk_ai_1",
                serverId: "srv-1",
                title: "AI Task",
                status: "working",
                round: 2,
                liveSummary: "Step 2 newer raw summary",
                updatedAt: 23000
            )
        ]
        let mergedDriftedTasks = WatchGlobalTaskRow.mergePreservingAiSummaries(restTasksDriftedForward, aiCandidates: mergedAnchoredTasks)
        assertCondition(mergedDriftedTasks[0].liveSummary == "Step 2 newer raw summary" && mergedDriftedTasks[0].isAiSummary == nil, "consecutive REST updates past original source timestamp tolerance must clear stale AI even in same status/round")

        // Missing nil/nil timestamps must NOT count as matching evidence
        let nilTimestampAi = WatchGlobalTaskRow(taskId: "tsk_nil", serverId: "srv-1", title: "Nil", status: "working", round: 1, liveSummary: "AI nil", isAiSummary: true, updatedAt: nil)
        let nilTimestampIncoming = WatchGlobalTaskRow(taskId: "tsk_nil", serverId: "srv-1", title: "Nil", status: "working", round: 1, liveSummary: "New raw", updatedAt: nil)
        let mergedNilTasks = WatchGlobalTaskRow.mergePreservingAiSummaries([nilTimestampIncoming], aiCandidates: [nilTimestampAi])
        assertCondition(mergedNilTasks[0].liveSummary == "New raw" && mergedNilTasks[0].isAiSummary == nil, "nil/nil timestamps must not preserve AI summary")

        // Revocation (aiSummaryEnabled == false) strips AI summaries and restores raw fallback rows cleanly
        let revokedContextPayload = """
        {
          "v": 1,
          "snapshotStatus": "fresh",
          "servers": [],
          "aiSummaryEnabled": false,
          "sessions": [
            {
              "serverId": "srv-1",
              "sessionName": "deck_ai_main",
              "title": "AI Main",
              "state": "working",
              "agentBadge": "cc",
              "isSubSession": false,
              "previewText": "Raw preview restored",
              "previewUpdatedAt": 10000
            }
          ],
          "tasks": [
            {
              "taskId": "tsk_ai_1",
              "serverId": "srv-1",
              "title": "AI Task",
              "status": "working",
              "round": 2,
              "liveSummary": "Raw task restored",
              "updatedAt": 20000
            }
          ]
        }
        """.data(using: .utf8)!
        let revokedContext = try decoder.decode(WatchApplicationContext.self, from: revokedContextPayload)
        assertCondition(revokedContext.aiSummaryEnabled == false, "aiSummaryEnabled=false should decode cleanly")
        let strippedSessions = WatchSessionRow.strippingAiSummaries(mergedSameSessions, fallbackRawRows: revokedContext.sessions)
        assertCondition(strippedSessions[0].previewText == "Raw preview restored" && !strippedSessions[0].effectiveIsAiSummary, "revocation must clear AI session flag and restore raw preview")
        let strippedTasks = WatchGlobalTaskRow.strippingAiSummaries(mergedAnchoredTasks, fallbackRawRows: revokedContext.tasks ?? [])
        assertCondition(strippedTasks[0].liveSummary == "Raw task restored" && strippedTasks[0].isAiSummary == nil && strippedTasks[0].aiSummarySourceUpdatedAt == nil, "revocation must clear AI task flag/sourceTs and restore raw summary")

        // Account reset context detection
        let accountResetPayload = """
        {
          "v": 1,
          "snapshotStatus": "stale",
          "generatedAt": 0,
          "currentServerId": null,
          "servers": [],
          "sessions": [],
          "aiSummaryEnabled": false,
          "apiKey": null
        }
        """.data(using: .utf8)!
        let accountResetContext = try decoder.decode(WatchApplicationContext.self, from: accountResetPayload)
        assertCondition(accountResetContext.isAccountResetContext, "signed-out empty context must match isAccountResetContext")
        assertCondition(!aiContext.isAccountResetContext, "active context with tasks/sessions must NOT match isAccountResetContext")

        // Causal account cache isolation: delayed disk wipe blocks immediate same-serverId hydration,
        // consecutive resets never skip prior wipes, and same-account offline cache stays intact.
        let coord = WatchDiskCacheCoordinator()
        let scopeA = WatchDiskCacheCoordinator.scopeFingerprint(for: "key-user-a")!
        let scopeB = WatchDiskCacheCoordinator.scopeFingerprint(for: "key-user-b")!
        let scopeC = WatchDiskCacheCoordinator.scopeFingerprint(for: "key-user-c")!
        assertCondition(scopeA != scopeB && scopeB != scopeC, "distinct credentials must map to distinct scope fingerprints")

        let tempCacheDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("watch-cache-causal-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempCacheDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempCacheDir) }
        let cachedSrv1Url = tempCacheDir.appendingPathComponent("imcodes.watch.cachedSessions.srv-1.json", isDirectory: false)

        // 1) User A caches AI-enriched session rows for srv-1 and normal same-account offline read succeeds
        coord.setActiveScopeKey(scopeA)
        let epochA = coord.epoch
        let userARows = [
            WatchSessionRow(
                serverId: "srv-1",
                sessionName: "deck_a_main",
                title: "User A Private",
                state: .working,
                agentBadge: "cc",
                isSubSession: false,
                previewText: "AI: User A secret summary",
                isAiSummary: true,
                previewUpdatedAt: 10000
            )
        ]
        let writeDone = DispatchSemaphore(value: 0)
        coord.enqueueWrite(epoch: epochA, scopeKey: scopeA) {
            if let data = coord.encodeScopedPayload(userARows, scopeKey: scopeA) {
                try? data.write(to: cachedSrv1Url, options: .atomic)
            }
            writeDone.signal()
        }
        _ = writeDone.wait(timeout: .now() + 2)
        let offlineDiskData = try Data(contentsOf: cachedSrv1Url)
        let offlineUserARead = coord.decodeScopedPayload([WatchSessionRow].self, from: offlineDiskData, epoch: epochA, expectedScopeKey: scopeA)
        assertCondition(offlineUserARead?.count == 1 && offlineUserARead?[0].previewText == "AI: User A secret summary", "same-account offline cache hydration must keep User A AI rows intact")

        // 2) Switch to User B (same serverId "srv-1") while the serial cache queue is still blocked (delayed disk wipe)
        let releaseDelayedQueue = DispatchSemaphore(value: 0)
        let blockEntered = DispatchSemaphore(value: 0)
        coord.enqueueBarrierBlockForTesting {
            blockEntered.signal()
            _ = releaseDelayedQueue.wait(timeout: .now() + 2)
        }
        _ = blockEntered.wait(timeout: .now() + 2)

        final class WipeCounter: @unchecked Sendable {
            private let lock = NSLock()
            var count = 0
            func inc() {
                lock.lock()
                count += 1
                lock.unlock()
            }
        }
        let wipeCounter = WipeCounter()
        let epochB = coord.beginAccountReset(nextScopeKey: scopeB) {
            wipeCounter.inc()
            try? FileManager.default.removeItem(at: cachedSrv1Url)
        }
        assertCondition(coord.hasPendingResetBarrier, "reset barrier must stay closed until async wipe completes")
        assertCondition(FileManager.default.fileExists(atPath: cachedSrv1Url.path), "precondition: stale User A file still exists on disk during delayed wipe")

        // Immediate hydration attempt for srv-1 under User B while User A's file still sits on disk
        let immediateReadB = coord.decodeScopedPayload([WatchSessionRow].self, from: offlineDiskData, epoch: epochB, expectedScopeKey: scopeB)
        assertCondition(immediateReadB == nil, "delayed disk wipe must block immediate User B hydration of User A cache for same serverId")

        // Consecutive reset to User C while Wipe #1 is still queued must not cancel/skip Wipe #1
        let epochC = coord.beginAccountReset(nextScopeKey: scopeC) {
            wipeCounter.inc()
            try? FileManager.default.removeItem(at: cachedSrv1Url)
        }
        releaseDelayedQueue.signal()
        coord.waitForIdleForTesting()
        assertCondition(wipeCounter.count == 2, "consecutive resets must execute every queued wipe unconditionally")
        assertCondition(!coord.hasPendingResetBarrier, "barrier clears once all queued wipes complete")
        assertCondition(!FileManager.default.fileExists(atPath: cachedSrv1Url.path), "stale User A cache file must be removed after wipe drains")

        // Even if stale scopeA data somehow sits on disk after barrier clears, scopeB/C ownership check rejects it
        let crossScopeReject = coord.decodeScopedPayload([WatchSessionRow].self, from: offlineDiskData, epoch: epochC, expectedScopeKey: scopeC)
        assertCondition(crossScopeReject == nil, "cross-credential disk payload must always be rejected even when barrier is clear")

        print("watch-ios-smoke ok")
    }
}
