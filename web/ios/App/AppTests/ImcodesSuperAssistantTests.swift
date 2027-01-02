import Foundation

final class TestLockedBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: Value

    init(_ value: Value) {
        self.storage = value
    }

    func set(_ value: Value) {
        lock.lock()
        storage = value
        lock.unlock()
    }

    func get() -> Value {
        lock.lock()
        defer { lock.unlock() }
        return storage
    }

    func append(_ transform: (inout Value) -> Void) {
        lock.lock()
        transform(&storage)
        lock.unlock()
    }
}

@main
struct ImcodesSuperAssistantTests {
    static let passed = TestLockedBox(0)
    static let failed = TestLockedBox(0)

    static func expect(_ condition: Bool, _ message: String) {
        if condition {
            passed.set(passed.get() + 1)
        } else {
            failed.set(failed.get() + 1)
            fputs("FAIL: \(message)\n", stderr)
        }
    }

    static func makeSuiteDefaults(_ name: String) -> UserDefaults {
        let suite = UserDefaults(suiteName: name)!
        suite.removePersistentDomain(forName: name)
        return suite
    }

    static func makeAction(
        id: String = "mact_test_1",
        deviceId: String? = nil,
        actionType: String,
        title: String = "Test Action",
        body: String = "",
        payload: [String: ImcodesJSONValue]
    ) -> ImcodesMobileActionRecord {
        ImcodesMobileActionRecord(
            id: id,
            deviceId: deviceId,
            delivery: "queue",
            status: "claimed",
            actionType: actionType,
            title: title,
            body: body,
            payload: payload,
            tag: "home",
            originServerId: "srv_1",
            originSessionName: "deck_app_brain",
            createdAt: 1_700_000_000_000,
            expiresAt: 1_700_086_400_000,
            claimedAt: 1_700_000_001_000,
            completedAt: nil
        )
    }

    static func main() async {
        let secret = "imk_super_secret_token_xyz999"
        let creds = ImcodesSmsCredentials(
            serverUrl: "https://app.example.test///",
            apiKey: secret,
            userId: "u_owner_1"
        )
        let suiteName = "com.im.codes.super-assistant-tests.\(UUID().uuidString)"
        let defaults = makeSuiteDefaults(suiteName)
        defer {
            ImcodesShortcutClient.clearTargetsCache(defaults: defaults)
            defaults.removePersistentDomain(forName: suiteName)
        }

        // 1. Dynamic targets fetch + caching + account isolation.
        ImcodesShortcutClient.clearTargetsCache(defaults: defaults)
        let fetchCount = TestLockedBox(0)
        let targetsJSON = """
        {
          "ok": true,
          "servers": [{"serverId":"srv_1","serverName":"Mac Mini","online":true}],
          "sessions": [{
            "serverId":"srv_1","serverName":"Mac Mini","sessionName":"deck_app_brain",
            "label":"董事长办公室","projectName":"imcodes","role":"brain",
            "orgUnitName":"总办","online":true,"state":"idle","isDefault":true
          }],
          "remoteDesktops": [{"nodeId":"1234567890","displayName":"Office Mac","online":true,"role":"controlled"}]
        }
        """
        let t1 = await ImcodesShortcutClient.fetchTargets(
            loadCredentials: { creds },
            transport: { req in
                fetchCount.set(fetchCount.get() + 1)
                expect(req.url?.absoluteString == "https://app.example.test/api/mobile-assistant/shortcuts/targets", "targets URL")
                expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer \(secret)", "targets Bearer header")
                return (Data(targetsJSON.utf8), 200)
            },
            defaults: defaults,
            now: { Date(timeIntervalSince1970: 1_700_000_000) }
        )
        expect(t1.ok && t1.value?.sessions.count == 1 && t1.value?.remoteDesktops.count == 1, "targets decoded")
        expect(t1.value?.sessions.first?.compositeId == "srv_1|deck_app_brain", "compositeId format")
        expect(t1.value?.sessions.first?.displayTitle == "董事长办公室 (总办)", "displayTitle includes dept")

        // Cached hit within 60s avoids second network call.
        let t2 = await ImcodesShortcutClient.fetchTargets(
            loadCredentials: { creds },
            transport: { _ in
                fetchCount.set(fetchCount.get() + 1)
                return (Data(targetsJSON.utf8), 200)
            },
            defaults: defaults,
            now: { Date(timeIntervalSince1970: 1_700_000_030) }
        )
        expect(t2.ok && fetchCount.get() == 1, "targets cache hit avoids HTTP call")

        // Expired cache triggers refresh.
        let t3 = await ImcodesShortcutClient.fetchTargets(
            loadCredentials: { creds },
            transport: { _ in
                fetchCount.set(fetchCount.get() + 1)
                return (Data(targetsJSON.utf8), 200)
            },
            defaults: defaults,
            now: { Date(timeIntervalSince1970: 1_700_000_065) }
        )
        expect(t3.ok && fetchCount.get() == 2, "expired targets cache refreshes")

        // Different user never reads cached targets from first user.
        let otherCreds = ImcodesSmsCredentials(serverUrl: "https://app.example.test", apiKey: secret, userId: "u_other")
        let t4 = await ImcodesShortcutClient.fetchTargets(
            loadCredentials: { otherCreds },
            transport: { _ in
                fetchCount.set(fetchCount.get() + 1)
                return (Data(targetsJSON.utf8), 200)
            },
            defaults: defaults,
            now: { Date(timeIntervalSince1970: 1_700_000_070) }
        )
        expect(t4.ok && fetchCount.get() == 3, "cache isolated per user")

        // 2. Deep links for voice, session, and remote desktop.
        expect(
            ImcodesShortcutClient.buildVoiceDeepLink(serverId: "srv_1", sessionName: "deck_app_brain")?.absoluteString
                == "imcodes://voice?serverId=srv_1&sessionName=deck_app_brain",
            "voice deep link with session"
        )
        expect(
            ImcodesShortcutClient.buildVoiceDeepLink(serverId: nil, sessionName: nil)?.absoluteString
                == "imcodes://voice",
            "voice deep link without session"
        )
        expect(
            ImcodesShortcutClient.buildSessionDeepLink(serverId: "srv_1", sessionName: "deck_app_brain")?.absoluteString
                == "imcodes://session/deck_app_brain?serverId=srv_1",
            "session deep link"
        )
        expect(
            ImcodesShortcutClient.buildRemoteDesktopDeepLink(nodeId: "1234567890")?.absoluteString
                == "imcodes://remote-desktop/1234567890",
            "remote desktop deep link"
        )

        // 3. sendMessage JSON + multipart + partial-target rejection + secret redaction.
        let sendReqBox = TestLockedBox<URLRequest?>(nil)
        let sendOk = await ImcodesShortcutClient.sendMessage(
            text: "  帮我查一下日志  ",
            title: "快捷指令",
            serverId: "srv_1",
            sessionName: "deck_app_brain",
            loadCredentials: { creds },
            transport: { req in
                sendReqBox.set(req)
                return (Data(#"{"ok":true,"dispatched":true,"commandId":"msc_1","targetServerId":"srv_1","targetSessionName":"deck_app_brain","attachmentsAccepted":0}"#.utf8), 200)
            }
        )
        expect(sendOk.ok && sendOk.value?.dispatched == true, "sendMessage JSON succeeds")
        expect(sendReqBox.get()?.url?.absoluteString == "https://app.example.test/api/mobile-assistant/shortcuts/send", "send URL")
        if let body = sendReqBox.get()?.httpBody,
           let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any] {
            expect(obj["text"] as? String == "帮我查一下日志", "send text trimmed")
            expect(obj["serverId"] as? String == "srv_1" && obj["sessionName"] as? String == "deck_app_brain", "send target fields")
        } else {
            expect(false, "send JSON decode")
        }

        let halfTarget = ImcodesShortcutClient.buildSendRequest(
            credentials: creds,
            text: "hi",
            serverId: "srv_1",
            sessionName: nil
        )
        if case .failure(let err) = halfTarget {
            expect(err.errorCode == "invalid_target", "incomplete target rejected")
        } else {
            expect(false, "incomplete target should fail")
        }

        let mpSend = ImcodesShortcutClient.buildSendRequest(
            credentials: creds,
            text: nil,
            attachments: [ImcodesSmsAttachmentPayload(filename: "shot.png", mimeType: "image/png", data: Data([0x89, 0x50, 0x4E, 0x47]))],
            boundary: "Boundary-Send-Test"
        )
        if case .success(let req) = mpSend {
            expect(req.value(forHTTPHeaderField: "Content-Type") == "multipart/form-data; boundary=Boundary-Send-Test", "multipart send content-type")
            expect(req.timeoutInterval == ImcodesSmsForwarder.multipartRequestTimeoutSeconds, "multipart send timeout")
        } else {
            expect(false, "media-only multipart send should succeed")
        }

        let sendErr = await ImcodesShortcutClient.sendMessage(
            text: "hi",
            loadCredentials: { creds },
            transport: { _ in (Data(#"{"ok":false,"error":"denied Bearer \#(secret)"}"#.utf8), 500) }
        )
        expect(!sendErr.ok && !sendErr.dialog.contains(secret) && sendErr.dialog.contains("[redacted]"), "sendMessage redacts secret")

        // 4. forwardEvent encodes category, title, metadata.tag, and defaults body to title when body is omitted.
        let eventReqBox = TestLockedBox<URLRequest?>(nil)
        let eventOk = await ImcodesShortcutClient.forwardEvent(
            category: .transaction,
            sender: "Apple Pay",
            title: "Starbucks ¥38.00",
            body: nil,
            tag: "expense",
            loadCredentials: { creds },
            transport: { req in
                eventReqBox.set(req)
                return (Data(#"{"ok":true,"accepted":1,"duplicates":0,"filteredOtp":0,"filteredByFilter":0}"#.utf8), 200)
            },
            nowMs: { 1_700_000_001_234 }
        )
        expect(eventOk.ok && eventOk.outcome == .forwarded, "forwardEvent succeeds")
        if let body = eventReqBox.get()?.httpBody,
           let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
           let msgs = obj["messages"] as? [[String: Any]],
           let msg = msgs.first,
           let meta = msg["metadata"] as? [String: Any] {
            expect(obj["deviceId"] == nil, "forwardEvent omits unregistered deviceId")
            expect(msg["category"] as? String == "transaction", "event category encoded")
            expect(msg["title"] as? String == "Starbucks ¥38.00", "event title encoded")
            expect(msg["body"] as? String == "Starbucks ¥38.00", "empty body falls back to title")
            expect(meta["tag"] as? String == "expense", "event tag encoded in metadata")
        } else {
            expect(false, "forwardEvent JSON payload decode")
        }

        // 5. fetchBrief with lang query and summary.
        let briefReqBox = TestLockedBox<URLRequest?>(nil)
        let briefRes = await ImcodesShortcutClient.fetchBrief(
            lang: "zh",
            loadCredentials: { creds },
            transport: { req in
                briefReqBox.set(req)
                return (Data(#"{"ok":true,"summary":"当前有 2 个进行中任务。","activeTasksCount":2,"pendingApprovalsCount":1,"unreadReportsCount":0,"recentReports":[]}"#.utf8), 200)
            }
        )
        expect(briefRes.ok && briefRes.dialog == "当前有 2 个进行中任务。", "brief summary returned")
        expect(briefReqBox.get()?.url?.absoluteString == "https://app.example.test/api/mobile-assistant/shortcuts/brief?lang=zh", "brief URL carries lang")

        // 6. claimPendingAction sends limit=1 and autoAck matches bound action deviceId.
        let recordedRequests = TestLockedBox<[URLRequest]>([])
        let boundActionJSON = """
        {
          "ok": true,
          "actions": [{
            "id":"mact_bound_1","deviceId":"dev_iphone_1","delivery":"queue","status":"claimed",
            "actionType":"run_shortcut","title":"回家模式","body":"",
            "payload":{"shortcutName":"打开回家模式","input":{"room":"客厅","lights":true}},
            "tag":"home","originServerId":"srv_1","originSessionName":"deck_app_brain",
            "createdAt":1700000000000,"expiresAt":1700086400000,"claimedAt":1700000001000,"completedAt":null
          }]
        }
        """
        let ackRespJSON = """
        {
          "ok": true,
          "action": {
            "id":"mact_bound_1","deviceId":"dev_iphone_1","delivery":"queue","status":"executed",
            "actionType":"run_shortcut","title":"回家模式","body":"",
            "payload":{"shortcutName":"打开回家模式","input":{"room":"客厅","lights":true}},
            "tag":"home","originServerId":"srv_1","originSessionName":"deck_app_brain",
            "createdAt":1700000000000,"expiresAt":1700086400000,"claimedAt":1700000001000,"completedAt":1700000002000
          }
        }
        """
        let claimed = await ImcodesShortcutClient.claimPendingAction(
            tag: "home",
            deviceId: "dev_iphone_1",
            autoAck: true,
            loadCredentials: { creds },
            transport: { req in
                recordedRequests.append { $0.append(req) }
                if req.url?.path.hasSuffix("/claim") == true {
                    return (Data(boundActionJSON.utf8), 200)
                }
                return (Data(ackRespJSON.utf8), 200)
            }
        )
        let reqs = recordedRequests.get()
        expect(claimed.ok && (claimed.value ?? nil)?.id == "mact_bound_1", "bound claim returns action")
        expect(reqs.count == 2, "autoAck sends claim + ack")
        if let claimBody = reqs.first?.httpBody,
           let obj = try? JSONSerialization.jsonObject(with: claimBody) as? [String: Any] {
            expect(obj["limit"] as? Int == 1, "claim strictly sends limit=1")
            expect(obj["tag"] as? String == "home", "claim sends tag")
            expect(obj["deviceId"] as? String == "dev_iphone_1", "claim sends deviceId")
        } else {
            expect(false, "claim body decode")
        }
        if let ackReq = reqs.last,
           let ackBody = ackReq.httpBody,
           let obj = try? JSONSerialization.jsonObject(with: ackBody) as? [String: Any] {
            expect(ackReq.url?.path == "/api/mobile-assistant/actions/mact_bound_1/ack", "ack URL")
            expect(obj["ok"] as? Bool == true, "ack sends ok boolean")
            expect(obj["deviceId"] as? String == "dev_iphone_1", "ack matches bound deviceId")
        } else {
            expect(false, "ack body decode")
        }

        // Unbound claim omits deviceId on both claim and ack.
        let unboundReqs = TestLockedBox<[URLRequest]>([])
        _ = await ImcodesShortcutClient.claimPendingAction(
            tag: nil,
            deviceId: nil,
            autoAck: true,
            loadCredentials: { creds },
            transport: { req in
                unboundReqs.append { $0.append(req) }
                if req.url?.path.hasSuffix("/claim") == true {
                    return (Data(#"{"ok":true,"actions":[{"id":"mact_u1","deviceId":null,"delivery":"queue","status":"claimed","actionType":"copy_clipboard","title":"Copy","body":"","payload":{"text":"hello"},"tag":null,"originServerId":null,"originSessionName":null,"createdAt":1,"expiresAt":9999999999999,"claimedAt":2,"completedAt":null}]}"#.utf8), 200)
                }
                return (Data(#"{"ok":true,"action":{"id":"mact_u1","deviceId":null,"delivery":"queue","status":"executed","actionType":"copy_clipboard","title":"Copy","body":"","payload":{"text":"hello"},"tag":null,"originServerId":null,"originSessionName":null,"createdAt":1,"expiresAt":9999999999999,"claimedAt":2,"completedAt":3}}"#.utf8), 200)
            }
        )
        if let cBody = unboundReqs.get().first?.httpBody,
           let cObj = try? JSONSerialization.jsonObject(with: cBody) as? [String: Any],
           let aBody = unboundReqs.get().last?.httpBody,
           let aObj = try? JSONSerialization.jsonObject(with: aBody) as? [String: Any] {
            expect(cObj["limit"] as? Int == 1 && cObj["deviceId"] == nil, "unbound claim sends limit=1 and omits deviceId")
            expect(aObj["ok"] as? Bool == true && aObj["deviceId"] == nil, "unbound ack sends ok and omits deviceId")
        } else {
            expect(false, "unbound claim/ack decode")
        }

        // Reject invalid action ID locally.
        expect(!ImcodesShortcutClient.isValidActionId("../evil"), "traversal action ID blocked")
        expect(!ImcodesShortcutClient.isValidActionId("bad id?x=1"), "query-injection action ID blocked")

        // 7. MobileAssistantActionExecutor: shortcuts:// CJK & special char encoding + JSON object input.
        let shortcutURL = MobileAssistantActionExecutor.buildShortcutRunURL(
            name: "打开 空调&灯光?",
            input: "温度=24#客厅 🌙"
        )
        expect(shortcutURL != nil, "CJK shortcut URL built")
        let sStr = shortcutURL?.absoluteString ?? ""
        expect(sStr.hasPrefix("shortcuts://run-shortcut?name="), "shortcuts scheme")
        expect(!sStr.contains(" ") && !sStr.contains("空调") && !sStr.contains("温度="), "CJK/spaces/equals percent-encoded")
        if let shortcutURL, let comps = URLComponents(url: shortcutURL, resolvingAgainstBaseURL: false) {
            let items = comps.queryItems ?? []
            expect(items.first(where: { $0.name == "name" })?.value == "打开 空调&灯光?", "shortcut name round-trips")
            expect(items.first(where: { $0.name == "input" })?.value == "text", "shortcut input=text")
            expect(items.first(where: { $0.name == "text" })?.value == "温度=24#客厅 🌙", "shortcut text round-trips")
        }

        let jsonInputAction = makeAction(
            actionType: "run_shortcut",
            payload: [
                "shortcutName": .string("回家"),
                "input": .object(["lights": .bool(true), "temp": .number(23)]),
            ]
        )
        let jsonFields = ImcodesShortcutClient.extractStructuredActionFields(from: jsonInputAction)
        expect(jsonFields.text == #"{"lights":true,"temp":23}"#, "payload.input object serialized to sorted JSON")
        if case .openURL(let url) = MobileAssistantActionExecutor.buildExecutionPlan(for: jsonInputAction) {
            expect(url.scheme == "shortcuts", "json input shortcut plan opens shortcuts://")
        } else {
            expect(false, "json input shortcut plan should open URL")
        }

        // 8. Navigation URLs: destination-only, coordinate-only, and all 3 map providers.
        let appleCoord = MobileAssistantActionExecutor.buildNavigationURL(
            destination: nil, latitude: 30.2741, longitude: 120.1551, mode: "walking", provider: .apple
        )
        expect(appleCoord?.absoluteString == "maps://?daddr=30.2741%2C120.1551&dirflg=w", "Apple Maps coordinate-only")
        let amapCoord = MobileAssistantActionExecutor.buildNavigationURL(
            destination: "西湖", latitude: 30.24, longitude: 120.14, mode: "transit", provider: .amap
        )
        expect(amapCoord?.absoluteString.hasPrefix("iosamap://path?sourceApplication=IM.codes&dlat=30.24&dlon=120.14&dname=") == true && amapCoord?.absoluteString.hasSuffix("&dev=0&t=1") == true, "Amap URL with coords+name")
        let baiduCoord = MobileAssistantActionExecutor.buildNavigationURL(
            destination: nil, latitude: 39.9, longitude: 116.4, mode: "bicycling", provider: .baidu
        )
        expect(baiduCoord?.absoluteString.contains("mode=riding") == true && baiduCoord?.absoluteString.contains("latlng%3A39.9%2C116.4") == true, "Baidu coordinate-only URL")
        expect(MobileAssistantActionExecutor.buildNavigationURL(destination: nil, latitude: 30.0, longitude: nil, mode: nil) == nil, "half coordinates rejected")
        expect(MobileAssistantActionExecutor.buildNavigationURL(destination: nil, latitude: 95.0, longitude: 120.0, mode: nil) == nil, "out-of-range latitude rejected")

        let coordNavAction = makeAction(
            actionType: "open_navigation",
            payload: ["latitude": .number(30.2741), "longitude": .number(120.1551), "mode": .string("driving")]
        )
        let coordFields = ImcodesShortcutClient.extractStructuredActionFields(from: coordNavAction)
        expect(coordFields.destination == "30.2741,120.1551", "coordinate-only destination field")
        expect(coordFields.url.hasPrefix("maps://?daddr="), "coordinate-only nav URL")

        // 9. Phone sanitization & dial injection blocking.
        expect(MobileAssistantActionExecutor.sanitizePhoneNumber("+86 (138) 0013-8000") == "+8613800138000", "valid phone normalized")
        expect(MobileAssistantActionExecutor.sanitizePhoneNumber("10086;1234") == nil, "semicolon blocked in phone")
        expect(MobileAssistantActionExecutor.sanitizePhoneNumber("10086?body=hi") == nil, "query blocked in phone")
        expect(MobileAssistantActionExecutor.sanitizePhoneNumber("abc-def") == nil, "digitless phone blocked")

        // 10. SMS multi-recipient (`recipients` array + `recipient` singular) & dedup.
        let smsAction = makeAction(
            actionType: "compose_sms",
            payload: [
                "recipient": .string("10086"),
                "recipients": .array([.string("10086"), .string("+86 10010")]),
                "body": .string("你好&再见"),
            ]
        )
        let smsFields = ImcodesShortcutClient.extractStructuredActionFields(from: smsAction)
        expect(smsFields.recipient == "10086,+8610010", "SMS recipients merged and deduplicated")
        expect(smsFields.phoneNumber == "10086", "SMS primary phoneNumber")
        if case .openURL(let smsUrl) = MobileAssistantActionExecutor.buildExecutionPlan(for: smsAction) {
            expect(smsUrl.absoluteString.hasPrefix("sms:/open?addresses=10086,%2B8610010&body="), "multi-recipient SMS URL")
        } else {
            expect(false, "multi-recipient SMS plan should open URL")
        }

        // 11. Email `to` array & header-injection rejection.
        let emailAction = makeAction(
            actionType: "compose_email",
            payload: [
                "to": .array([.string("a@example.com"), .string("b@example.com")]),
                "subject": .string("周报 & 审批"),
                "body": .string("请查收"),
            ]
        )
        let emailFields = ImcodesShortcutClient.extractStructuredActionFields(from: emailAction)
        expect(emailFields.recipient == "a@example.com,b@example.com", "email to array joined")
        if case .openURL(let mailUrl) = MobileAssistantActionExecutor.buildExecutionPlan(for: emailAction) {
            expect(mailUrl.absoluteString.hasPrefix("mailto:a@example.com,b@example.com?subject="), "multi-to mailto URL")
        } else {
            expect(false, "multi-to email plan should open URL")
        }
        expect(MobileAssistantActionExecutor.buildEmailURL(to: ["evil@example.com?bcc=x@y.com"], subject: nil, body: nil) == nil, "email query injection blocked")

        // 12. URL scheme allowlist blocks unsafe schemes.
        expect(MobileAssistantActionExecutor.sanitizeExternalActionURL("javascript:alert(1)") == nil, "javascript blocked")
        expect(MobileAssistantActionExecutor.sanitizeExternalActionURL("file:///etc/passwd") == nil, "file blocked")
        expect(MobileAssistantActionExecutor.sanitizeExternalActionURL("data:text/html,<h1>hi</h1>") == nil, "data blocked")
        expect(MobileAssistantActionExecutor.sanitizeExternalActionURL("ftp://example.com/a") == nil, "ftp blocked")
        expect(MobileAssistantActionExecutor.sanitizeExternalActionURL("https://user:pass@example.com") == nil, "userinfo blocked")
        expect(MobileAssistantActionExecutor.sanitizeExternalActionURL("https://example.com/a?b=1")?.absoluteString == "https://example.com/a?b=1", "https allowed")
        expect(MobileAssistantActionExecutor.sanitizeExternalActionURL("imcodes://session/deck_a_brain?serverId=s1")?.absoluteString == "imcodes://session/deck_a_brain?serverId=s1", "imcodes allowed")

        // 13. Clipboard, unsupported action type, and push notification origin validation.
        if case .copyClipboard(let txt) = MobileAssistantActionExecutor.buildExecutionPlan(for: makeAction(actionType: "copy_clipboard", payload: ["text": .string("OTP-safe note")])) {
            expect(txt == "OTP-safe note", "copy_clipboard plan")
        } else {
            expect(false, "copy_clipboard plan failed")
        }
        if case .rejected(let reason) = MobileAssistantActionExecutor.buildExecutionPlan(for: makeAction(actionType: "android_broadcast", payload: ["action": .string("foo.BAR")])) {
            expect(reason == "unsupported_action_type", "android_broadcast safely rejected on iOS")
        } else {
            expect(false, "android_broadcast should reject")
        }

        let validTap = MobileAssistantActionExecutor.extractNotificationActionId(
            userInfo: [
                "type": "mobile_assistant.action",
                "actionId": "mact_tap_1",
                "serverOrigin": "https://app.example.test",
            ],
            storedServerUrl: "https://app.example.test/api"
        )
        expect(validTap == "mact_tap_1", "matching origin push tap accepted")

        let crossOriginTap = MobileAssistantActionExecutor.extractNotificationActionId(
            userInfo: [
                "type": "mobile_assistant.action",
                "actionId": "mact_tap_2",
                "serverOrigin": "https://evil.example.test",
            ],
            storedServerUrl: "https://app.example.test"
        )
        expect(crossOriginTap == nil, "mismatched origin push tap rejected")

        // 14. Round 1 P0 #1: dispatched == false / missing dispatched must fail cleanly (JSON & multipart).
        let undispatchedJson = await ImcodesShortcutClient.sendMessage(
            text: "hi",
            loadCredentials: { creds },
            transport: { _ in (Data(#"{"ok":true,"dispatched":false,"attachmentsAccepted":0}"#.utf8), 200) }
        )
        expect(!undispatchedJson.ok && undispatchedJson.errorCode == "dispatch_unconfirmed", "JSON dispatched=false fails")

        let missingDispatched = await ImcodesShortcutClient.sendMessage(
            text: "hi",
            loadCredentials: { creds },
            transport: { _ in (Data(#"{"ok":true,"attachmentsAccepted":0}"#.utf8), 200) }
        )
        expect(!missingDispatched.ok && missingDispatched.errorCode == "dispatch_unconfirmed", "missing dispatched fails")

        let undispatchedMp = await ImcodesShortcutClient.sendMessage(
            text: "see files",
            attachments: [
                ImcodesSmsAttachmentPayload(filename: "a.png", mimeType: "image/png", data: Data([1, 2, 3])),
                ImcodesSmsAttachmentPayload(filename: "b.png", mimeType: "image/png", data: Data([4, 5, 6])),
            ],
            loadCredentials: { creds },
            transport: { _ in (Data(#"{"ok":true,"dispatched":false,"attachmentsAccepted":2}"#.utf8), 200) }
        )
        expect(
            !undispatchedMp.ok
                && undispatchedMp.errorCode == "dispatch_unconfirmed"
                && undispatchedMp.dialog.contains("2 attachments"),
            "multipart dispatched=false fails and reports uploaded attachment count"
        )

        // 15. Round 1 P0 #4: strict claim tag validation (no silent truncation or control-char stripping).
        let tag64 = String(repeating: "a", count: 64)
        let tag65 = String(repeating: "a", count: 64) + "b"
        if case .success(let req64) = ImcodesShortcutClient.buildClaimActionRequest(credentials: creds, tag: tag64),
           let body64 = req64.httpBody,
           let obj64 = try? JSONSerialization.jsonObject(with: body64) as? [String: Any] {
            expect(obj64["tag"] as? String == tag64, "64-char tag accepted verbatim")
        } else {
            expect(false, "64-char tag should succeed")
        }
        let claimZeroCalls = TestLockedBox(0)
        for badTag in [tag65, "home\nwork", "home\rwork", "home\0work"] {
            let badRes = await ImcodesShortcutClient.claimPendingAction(
                tag: badTag,
                loadCredentials: { creds },
                transport: { _ in
                    claimZeroCalls.set(claimZeroCalls.get() + 1)
                    return (Data(), 200)
                }
            )
            expect(!badRes.ok && badRes.errorCode == "invalid_tag", "bad claim tag rejected locally")
        }
        expect(claimZeroCalls.get() == 0, "invalid claim tags make zero HTTP calls")

        if case .success(let blankTagReq) = ImcodesShortcutClient.buildClaimActionRequest(credentials: creds, tag: "  \n  "),
           let blankBody = blankTagReq.httpBody,
           let blankObj = try? JSONSerialization.jsonObject(with: blankBody) as? [String: Any] {
            expect(blankObj["tag"] == nil, "whitespace-only tag omitted")
        } else {
            expect(false, "whitespace-only tag should produce request without tag")
        }
        if case .success(let trimTagReq) = ImcodesShortcutClient.buildClaimActionRequest(credentials: creds, tag: "  home  "),
           let trimBody = trimTagReq.httpBody,
           let trimObj = try? JSONSerialization.jsonObject(with: trimBody) as? [String: Any] {
            expect(trimObj["tag"] as? String == "home", "leading/trailing whitespace trimmed on claim tag")
        } else {
            expect(false, "trimmed tag should succeed")
        }

        // 16. Round 1 P0 #5: autoAck failures (409 cancelled, 410 expired, network error) block downstream execution; autoAck=false skips ack.
        let claimActionJSON = #"{"ok":true,"actions":[{"id":"mact_x","deviceId":"dev_1","delivery":"queue","status":"claimed","actionType":"copy_clipboard","title":"T","body":"","payload":{"text":"hi"},"tag":null,"originServerId":null,"originSessionName":null,"createdAt":1,"expiresAt":9999999999999,"claimedAt":2,"completedAt":null}]}"#
        let res409 = await ImcodesShortcutClient.claimPendingAction(
            autoAck: true,
            loadCredentials: { creds },
            transport: { req in
                if req.url?.path.hasSuffix("/claim") == true { return (Data(claimActionJSON.utf8), 200) }
                return (Data(#"{"ok":false,"error":"action cancelled"}"#.utf8), 409)
            }
        )
        expect(!res409.ok && (res409.value ?? nil) == nil && res409.errorCode == "ack_conflict", "409 autoAck conflict blocks downstream action")

        let res410 = await ImcodesShortcutClient.claimPendingAction(
            autoAck: true,
            loadCredentials: { creds },
            transport: { req in
                if req.url?.path.hasSuffix("/claim") == true { return (Data(claimActionJSON.utf8), 200) }
                return (Data(#"{"ok":false,"error":"action expired"}"#.utf8), 410)
            }
        )
        expect(!res410.ok && (res410.value ?? nil) == nil && res410.errorCode == "ack_expired", "410 autoAck expired blocks downstream action")

        struct NetFail: LocalizedError { var errorDescription: String? { "offline" } }
        let resAckNet = await ImcodesShortcutClient.claimPendingAction(
            autoAck: true,
            loadCredentials: { creds },
            transport: { req in
                if req.url?.path.hasSuffix("/claim") == true { return (Data(claimActionJSON.utf8), 200) }
                throw NetFail()
            }
        )
        expect(!resAckNet.ok && (resAckNet.value ?? nil) == nil && resAckNet.errorCode == "ack_unconfirmed", "network autoAck failure returns ack_unconfirmed")

        let noAckCalls = TestLockedBox(0)
        let resNoAck = await ImcodesShortcutClient.claimPendingAction(
            autoAck: false,
            loadCredentials: { creds },
            transport: { req in
                noAckCalls.set(noAckCalls.get() + 1)
                expect(req.url?.path.hasSuffix("/claim") == true, "autoAck=false never calls /ack")
                return (Data(claimActionJSON.utf8), 200)
            }
        )
        expect(resNoAck.ok && (resNoAck.value ?? nil)?.id == "mact_x" && noAckCalls.get() == 1, "autoAck=false skips ack and returns action")

        // 17. Round 1 P0 #2 & #3: Tap coordinator FIFO queue, dual-entry dedup, dismiss filter, and background-during-GET defer + retry.
        let dismissTap = MobileAssistantActionExecutor.extractNotificationActionId(
            userInfo: ["type": "mobile_assistant.action", "actionId": "mact_d1"],
            storedServerUrl: "https://app.example.test",
            actionIdentifier: "com.apple.UNNotificationDismissActionIdentifier"
        )
        expect(dismissTap == nil, "dismiss notification action ignored")

        let coordinator = MobileAssistantActionTapCoordinator()
        expect(coordinator.enqueue(actionId: "mact_q1") == true, "scene cold-launch enqueue succeeds")
        expect(coordinator.enqueue(actionId: "mact_q1") == false, "duplicate UNUserNotificationCenter enqueue deduped")
        expect(coordinator.enqueue(actionId: "mact_q2") == true, "second distinct cold-launch tap retained in FIFO queue")
        expect(coordinator.pendingCount == 2, "both cold-launch taps queued without overwrite")

        let isActiveBox = TestLockedBox(false)
        let fetchedIds = TestLockedBox<[String]>([])
        let executedIds = TestLockedBox<[String]>([])
        let ackedIds = TestLockedBox<[String]>([])

        // Inactive drain does nothing.
        await coordinator.drainIfActive(
            isActive: { isActiveBox.get() },
            fetchAction: { id in
                fetchedIds.append { $0.append(id) }
                return ImcodesShortcutActionResult(ok: true, value: makeAction(id: id, actionType: "copy_clipboard", payload: ["text": .string(id)]), dialog: "", errorCode: nil)
            },
            executeIfActive: { act in
                executedIds.append { $0.append(act.id) }
                return .executed(ok: true, errorCode: nil, result: nil)
            },
            ackAction: { act, _, _, _ in ackedIds.append { $0.append(act.id) } }
        )
        expect(fetchedIds.get().isEmpty && executedIds.get().isEmpty && coordinator.pendingCount == 2, "inactive drain performs zero work")

        // App becomes active, backgrounded mid-GET on mact_q1 -> defers cleanly with zero exec & zero ack!
        isActiveBox.set(true)
        let deferOnce = TestLockedBox(true)
        await coordinator.drainIfActive(
            isActive: { isActiveBox.get() },
            fetchAction: { id in
                fetchedIds.append { $0.append(id) }
                if id == "mact_q1" && deferOnce.get() {
                    deferOnce.set(false)
                    isActiveBox.set(false)
                }
                return ImcodesShortcutActionResult(ok: true, value: makeAction(id: id, actionType: "copy_clipboard", payload: ["text": .string(id)]), dialog: "", errorCode: nil)
            },
            executeIfActive: { act in
                guard isActiveBox.get() else { return .deferred }
                executedIds.append { $0.append(act.id) }
                return .executed(ok: true, errorCode: nil, result: nil)
            },
            ackAction: { act, _, _, _ in ackedIds.append { $0.append(act.id) } }
        )
        expect(executedIds.get().isEmpty && ackedIds.get().isEmpty && coordinator.pendingCount == 2, "backgrounded during GET defers with zero side effect and zero ack")

        // Returning to active drains both mact_q1 and mact_q2 in FIFO order exactly once.
        isActiveBox.set(true)
        await coordinator.drainIfActive(
            isActive: { isActiveBox.get() },
            fetchAction: { id in
                fetchedIds.append { $0.append(id) }
                return ImcodesShortcutActionResult(ok: true, value: makeAction(id: id, actionType: "copy_clipboard", payload: ["text": .string(id)]), dialog: "", errorCode: nil)
            },
            executeIfActive: { act in
                executedIds.append { $0.append(act.id) }
                return .executed(ok: true, errorCode: nil, result: nil)
            },
            ackAction: { act, _, _, _ in ackedIds.append { $0.append(act.id) } }
        )
        expect(executedIds.get() == ["mact_q1", "mact_q2"], "both queued actions execute once in FIFO order on resume")
        expect(ackedIds.get() == ["mact_q1", "mact_q2"] && coordinator.pendingCount == 0, "both queued actions acked once")

        // 18. Round 1 P0 #6: Localized offline subtitle assembly.
        expect(
            ImcodesShortcutClient.formatTargetSubtitle(orgUnitName: "总办", projectName: "imcodes", online: false, offlineLabel: "离线") == "总办 · imcodes · 离线",
            "zh-Hans offline subtitle includes dept, project, and localized offline label"
        )
        expect(
            ImcodesShortcutClient.formatTargetSubtitle(orgUnitName: nil, projectName: nil, online: false, offlineLabel: "離線") == "離線",
            "zh-Hant offline subtitle"
        )
        expect(
            ImcodesShortcutClient.formatTargetSubtitle(orgUnitName: "总办", projectName: "imcodes", online: true, offlineLabel: "离线") == "总办 · imcodes",
            "online subtitle omits offline label"
        )

        // 19. Round 1 P1: Normalized navigation payload produces Apple -> Amap -> Baidu fallback candidates.
        let navNormalized = makeAction(
            actionType: "open_navigation",
            payload: ["destination": .string("西湖"), "latitude": .number(30.24), "longitude": .number(120.14), "mode": .string("walking")]
        )
        let navCandidates = MobileAssistantActionExecutor.buildNavigationURLCandidates(for: navNormalized)
        expect(
            navCandidates.map { $0.scheme ?? "" } == ["maps", "iosamap", "baidumap"],
            "normalized navigation payload yields Apple, Amap, and Baidu candidates in order"
        )

        // 20. Round 2 P0 #1: Coalesced wakeup when sceneDidBecomeActive fires BEFORE `.deferred` finishes returning.
        let nestedWakeCoordinator = MobileAssistantActionTapCoordinator()
        _ = nestedWakeCoordinator.enqueue(actionId: "mact_nested1")
        let nestedActive = TestLockedBox(true)
        let nestedDeferOnce = TestLockedBox(true)
        let nestedExecuted = TestLockedBox<[String]>([])
        let nestedAcked = TestLockedBox<[String]>([])
        await nestedWakeCoordinator.drainIfActive(
            isActive: { nestedActive.get() },
            fetchAction: { id in
                ImcodesShortcutActionResult(ok: true, value: makeAction(id: id, actionType: "copy_clipboard", payload: ["text": .string(id)]), dialog: "", errorCode: nil)
            },
            executeIfActive: { act in
                if nestedDeferOnce.get() {
                    nestedDeferOnce.set(false)
                    // Simulate scene becoming active again while previous drain is still returning `.deferred`.
                    nestedActive.set(true)
                    await nestedWakeCoordinator.drainIfActive(
                        isActive: { nestedActive.get() },
                        fetchAction: { id in
                            ImcodesShortcutActionResult(ok: true, value: makeAction(id: id, actionType: "copy_clipboard", payload: ["text": .string(id)]), dialog: "", errorCode: nil)
                        },
                        executeIfActive: { a in
                            nestedExecuted.append { $0.append(a.id) }
                            return .executed(ok: true, errorCode: nil, result: nil)
                        },
                        ackAction: { a, _, _, _ in nestedAcked.append { $0.append(a.id) } }
                    )
                    return .deferred
                }
                nestedExecuted.append { $0.append(act.id) }
                return .executed(ok: true, errorCode: nil, result: nil)
            },
            ackAction: { act, _, _, _ in nestedAcked.append { $0.append(act.id) } }
        )
        expect(
            nestedWakeCoordinator.pendingCount == 0
                && nestedExecuted.get() == ["mact_nested1"]
                && nestedAcked.get() == ["mact_nested1"],
            "nested active wakeup before .deferred drains queue with zero extra flush and executes/acks exactly once"
        )

        // 21. Round 2 P0 #2: Transient GET failures (network_error, 503, 429, 408) retain actionId for next activation; terminal errors (404, 410, 409) never retry.
        let fetch503 = await ImcodesShortcutClient.fetchAction(
            actionId: "mact_503",
            loadCredentials: { creds },
            transport: { _ in (Data(#"{"ok":false,"error":"unavailable"}"#.utf8), 503) }
        )
        expect(
            !fetch503.ok
                && fetch503.errorCode == "transient_http_error"
                && ImcodesShortcutClient.isTransientFetchError(fetch503.errorCode),
            "HTTP 503 classified as transient_http_error"
        )
        let fetch429 = await ImcodesShortcutClient.fetchAction(
            actionId: "mact_429",
            loadCredentials: { creds },
            transport: { _ in (Data(#"{"ok":false,"error":"rate limit"}"#.utf8), 429) }
        )
        expect(ImcodesShortcutClient.isTransientFetchError(fetch429.errorCode), "HTTP 429 classified as transient_http_error")
        let fetch410 = await ImcodesShortcutClient.fetchAction(
            actionId: "mact_410",
            loadCredentials: { creds },
            transport: { _ in (Data(#"{"ok":false,"error":"expired"}"#.utf8), 410) }
        )
        expect(
            !fetch410.ok
                && fetch410.errorCode == "expired"
                && !ImcodesShortcutClient.isTransientFetchError(fetch410.errorCode),
            "HTTP 410 classified as terminal expired"
        )
        let fetch409 = await ImcodesShortcutClient.fetchAction(
            actionId: "mact_409",
            loadCredentials: { creds },
            transport: { _ in (Data(#"{"ok":false,"error":"cancelled"}"#.utf8), 409) }
        )
        expect(
            !fetch409.ok
                && fetch409.errorCode == "conflict"
                && !ImcodesShortcutClient.isTransientFetchError(fetch409.errorCode),
            "HTTP 409 classified as terminal conflict"
        )

        let retryCoordinator = MobileAssistantActionTapCoordinator()
        _ = retryCoordinator.enqueue(actionId: "mact_net")
        _ = retryCoordinator.enqueue(actionId: "mact_503_q")
        _ = retryCoordinator.enqueue(actionId: "mact_term_410")
        let firstPassFetches = TestLockedBox<[String]>([])
        let retryExec = TestLockedBox<[String]>([])
        let retryAck = TestLockedBox<[String]>([])
        await retryCoordinator.drainIfActive(
            isActive: { true },
            fetchAction: { id in
                firstPassFetches.append { $0.append(id) }
                if id == "mact_net" {
                    return ImcodesShortcutActionResult(ok: false, value: nil, dialog: "offline", errorCode: "network_error")
                }
                if id == "mact_503_q" {
                    return ImcodesShortcutActionResult(ok: false, value: nil, dialog: "503", errorCode: "transient_http_error")
                }
                return ImcodesShortcutActionResult(ok: false, value: nil, dialog: "expired", errorCode: "expired")
            },
            executeIfActive: { act in
                retryExec.append { $0.append(act.id) }
                return .executed(ok: true, errorCode: nil, result: nil)
            },
            ackAction: { act, _, _, _ in retryAck.append { $0.append(act.id) } }
        )
        expect(
            firstPassFetches.get() == ["mact_net", "mact_503_q", "mact_term_410"]
                && retryCoordinator.pendingCount == 2
                && retryExec.get().isEmpty
                && retryAck.get().isEmpty,
            "transient GET failures retained without tight retry loop while terminal 410 is dropped"
        )
        // Duplicate enqueue while retained is rejected.
        expect(retryCoordinator.enqueue(actionId: "mact_net") == false, "retained transient actionId stays deduped")
        // Second pass succeeds for retained transient IDs and never refetches terminal 410.
        let secondPassFetches = TestLockedBox<[String]>([])
        await retryCoordinator.drainIfActive(
            isActive: { true },
            fetchAction: { id in
                secondPassFetches.append { $0.append(id) }
                return ImcodesShortcutActionResult(ok: true, value: makeAction(id: id, actionType: "copy_clipboard", payload: ["text": .string(id)]), dialog: "", errorCode: nil)
            },
            executeIfActive: { act in
                retryExec.append { $0.append(act.id) }
                return .executed(ok: true, errorCode: nil, result: nil)
            },
            ackAction: { act, _, _, _ in retryAck.append { $0.append(act.id) } }
        )
        expect(
            secondPassFetches.get() == ["mact_net", "mact_503_q"]
                && retryExec.get() == ["mact_net", "mact_503_q"]
                && retryAck.get() == ["mact_net", "mact_503_q"]
                && retryCoordinator.pendingCount == 0,
            "retained transient actions execute and ack exactly once after recovery; terminal 410 never retries"
        )

        // 22. Round 3 P0: Transient failure on A + nested active wakeup during B's ack retries A immediately with no third flush.
        let interleaveCoord = MobileAssistantActionTapCoordinator()
        _ = interleaveCoord.enqueue(actionId: "mact_A")
        _ = interleaveCoord.enqueue(actionId: "mact_B")
        let aFirst503 = TestLockedBox(true)
        let bWakeOnce = TestLockedBox(true)
        let interleaveExec = TestLockedBox<[String]>([])
        let interleaveAck = TestLockedBox<[String]>([])
        await interleaveCoord.drainIfActive(
            isActive: { true },
            fetchAction: { id in
                if id == "mact_A" && aFirst503.get() {
                    aFirst503.set(false)
                    return ImcodesShortcutActionResult(ok: false, value: nil, dialog: "503", errorCode: "transient_http_error")
                }
                return ImcodesShortcutActionResult(ok: true, value: makeAction(id: id, actionType: "copy_clipboard", payload: ["text": .string(id)]), dialog: "", errorCode: nil)
            },
            executeIfActive: { act in
                interleaveExec.append { $0.append(act.id) }
                return .executed(ok: true, errorCode: nil, result: nil)
            },
            ackAction: { act, _, _, _ in
                interleaveAck.append { $0.append(act.id) }
                if act.id == "mact_B" && bWakeOnce.get() {
                    bWakeOnce.set(false)
                    await interleaveCoord.drainIfActive(
                        isActive: { true },
                        fetchAction: { id in
                            ImcodesShortcutActionResult(ok: true, value: makeAction(id: id, actionType: "copy_clipboard", payload: ["text": .string(id)]), dialog: "", errorCode: nil)
                        },
                        executeIfActive: { a in
                            interleaveExec.append { $0.append(a.id) }
                            return .executed(ok: true, errorCode: nil, result: nil)
                        },
                        ackAction: { a, _, _, _ in interleaveAck.append { $0.append(a.id) } }
                    )
                }
            }
        )
        expect(
            interleaveCoord.pendingCount == 0
                && interleaveExec.get() == ["mact_B", "mact_A"]
                && interleaveAck.get() == ["mact_B", "mact_A"],
            "nested active wakeup during B's ack retries transient A once with zero extra flush and never replays B"
        )

        // 23. Round 3 P0 boundary: Persistent 503 with one nested wakeup retries exactly once and never spins.
        let spinCoord = MobileAssistantActionTapCoordinator()
        _ = spinCoord.enqueue(actionId: "mact_spin_A")
        _ = spinCoord.enqueue(actionId: "mact_spin_B")
        let spinAFetchCount = TestLockedBox(0)
        let spinBWakeOnce = TestLockedBox(true)
        let spinExec = TestLockedBox<[String]>([])
        let spinAck = TestLockedBox<[String]>([])
        await spinCoord.drainIfActive(
            isActive: { true },
            fetchAction: { id in
                if id == "mact_spin_A" {
                    spinAFetchCount.set(spinAFetchCount.get() + 1)
                    return ImcodesShortcutActionResult(ok: false, value: nil, dialog: "503", errorCode: "transient_http_error")
                }
                return ImcodesShortcutActionResult(ok: true, value: makeAction(id: id, actionType: "copy_clipboard", payload: ["text": .string(id)]), dialog: "", errorCode: nil)
            },
            executeIfActive: { act in
                spinExec.append { $0.append(act.id) }
                return .executed(ok: true, errorCode: nil, result: nil)
            },
            ackAction: { act, _, _, _ in
                spinAck.append { $0.append(act.id) }
                if act.id == "mact_spin_B" && spinBWakeOnce.get() {
                    spinBWakeOnce.set(false)
                    await spinCoord.drainIfActive(
                        isActive: { true },
                        fetchAction: { _ in
                            ImcodesShortcutActionResult(ok: false, value: nil, dialog: "503", errorCode: "transient_http_error")
                        },
                        executeIfActive: { _ in .executed(ok: true, errorCode: nil, result: nil) },
                        ackAction: { _, _, _, _ in }
                    )
                }
            }
        )
        expect(
            spinAFetchCount.get() == 2
                && spinCoord.pendingCount == 1
                && spinExec.get() == ["mact_spin_B"]
                && spinAck.get() == ["mact_spin_B"],
            "persistent 503 with one nested wakeup retries exactly once, retains A, and never spins"
        )

        // 24. Round 3 P0 boundary: Active wakeup arriving during A's failing fetch retries A once immediately.
        let fetchRaceCoord = MobileAssistantActionTapCoordinator()
        _ = fetchRaceCoord.enqueue(actionId: "mact_race_A")
        let raceFirstFail = TestLockedBox(true)
        let raceExec = TestLockedBox<[String]>([])
        let raceAck = TestLockedBox<[String]>([])
        await fetchRaceCoord.drainIfActive(
            isActive: { true },
            fetchAction: { id in
                if id == "mact_race_A" && raceFirstFail.get() {
                    raceFirstFail.set(false)
                    await fetchRaceCoord.drainIfActive(
                        isActive: { true },
                        fetchAction: { _ in
                            ImcodesShortcutActionResult(ok: true, value: makeAction(id: id, actionType: "copy_clipboard", payload: ["text": .string(id)]), dialog: "", errorCode: nil)
                        },
                        executeIfActive: { a in
                            raceExec.append { $0.append(a.id) }
                            return .executed(ok: true, errorCode: nil, result: nil)
                        },
                        ackAction: { a, _, _, _ in raceAck.append { $0.append(a.id) } }
                    )
                    return ImcodesShortcutActionResult(ok: false, value: nil, dialog: "net", errorCode: "network_error")
                }
                return ImcodesShortcutActionResult(ok: true, value: makeAction(id: id, actionType: "copy_clipboard", payload: ["text": .string(id)]), dialog: "", errorCode: nil)
            },
            executeIfActive: { act in
                raceExec.append { $0.append(act.id) }
                return .executed(ok: true, errorCode: nil, result: nil)
            },
            ackAction: { act, _, _, _ in raceAck.append { $0.append(act.id) } }
        )
        expect(
            fetchRaceCoord.pendingCount == 0
                && raceExec.get() == ["mact_race_A"]
                && raceAck.get() == ["mact_race_A"],
            "active wakeup arriving during failing GET retries A once without extra flush"
        )

        // Action-level attachment policy + mock-transport causal tests for SendMessage, ForwardEvent, and SendMedia.
        let attCreds = ImcodesSmsCredentials(serverUrl: "https://im.example.test", apiKey: "imk_test_key_12345678", userId: "u1")
        let validAttData = Data("receipt-data".utf8)
        let okSendJson = Data(#"{"ok":true,"dispatched":true,"targetServerId":"srv-1","targetSessionName":"deck_app_brain","attachmentsAccepted":0}"#.utf8)
        let okSendAttJson = Data(#"{"ok":true,"dispatched":true,"targetServerId":"srv-1","targetSessionName":"deck_app_brain","attachmentsAccepted":1}"#.utf8)
        let okEventJson = Data(#"{"ok":true,"accepted":1,"attachmentsAccepted":0,"duplicates":0}"#.utf8)

        func rawAtt(_ name: String, _ outcome: ImcodesSmsAttachmentReadOutcome) -> ImcodesSmsRawAttachmentInput {
            ImcodesSmsRawAttachmentInput(filename: name, mimeType: "application/octet-stream") { _, _ in outcome }
        }

        // SendMessage: text + [empty] -> skips empty and sends message via transport.
        let sendEmptyHits = TestLockedBox(0)
        let sendMsgEmpty = ImcodesSmsForwarder.resolveAttachmentInputs(
            [rawAtt("empty.txt", .empty)],
            for: .sendMessage(message: "Hello Brain")
        )
        expect(sendMsgEmpty.error == nil && sendMsgEmpty.payloads.isEmpty, "SendMessage(text, [empty]) skips empty placeholder")
        let sendMsgEmptyRes = await ImcodesShortcutClient.sendMessage(
            text: "Hello Brain",
            serverId: "srv-1",
            sessionName: "deck_app_brain",
            attachments: sendMsgEmpty.payloads,
            loadCredentials: { attCreds },
            transport: { _ in sendEmptyHits.append { $0 += 1 }; return (okSendJson, 200) }
        )
        expect(sendMsgEmptyRes.ok && sendEmptyHits.get() == 1, "SendMessage(text, [empty]) sends once")

        // SendMessage: text + [valid, empty] -> sends only valid attachment.
        let sendMixedHits = TestLockedBox(0)
        let sendMsgMixed = ImcodesSmsForwarder.resolveAttachmentInputs(
            [rawAtt("doc.pdf", .data(validAttData)), rawAtt("empty.bin", .empty)],
            for: .sendMessage(message: "Check PDF")
        )
        expect(sendMsgMixed.error == nil && sendMsgMixed.payloads.count == 1 && sendMsgMixed.payloads[0].filename == "doc.pdf", "SendMessage(text, mixed) keeps only valid attachment")
        let sendMsgMixedRes = await ImcodesShortcutClient.sendMessage(
            text: "Check PDF",
            serverId: "srv-1",
            sessionName: "deck_app_brain",
            attachments: sendMsgMixed.payloads,
            loadCredentials: { attCreds },
            transport: { _ in sendMixedHits.append { $0 += 1 }; return (okSendAttJson, 200) }
        )
        expect(sendMsgMixedRes.ok && sendMixedHits.get() == 1, "SendMessage(text, mixed) sends valid attachment once")

        // SendMessage: whitespace-only message + [empty] -> rejects attachmentEmpty with 0 HTTP calls.
        let sendBlankRes = ImcodesSmsForwarder.resolveAttachmentInputs(
            [rawAtt("empty.txt", .empty)],
            for: .sendMessage(message: "  \t\n ")
        )
        expect(sendBlankRes.error?.outcome == .attachmentEmpty, "SendMessage(blank, [empty]) rejects attachmentEmpty")

        // ForwardEvent: title-only (nil body) + [empty] -> skips empty and forwards event via transport.
        let eventHits = TestLockedBox(0)
        let eventTitleOnly = ImcodesSmsForwarder.resolveAttachmentInputs(
            [rawAtt("empty.txt", .empty)],
            for: .forwardEvent(title: "Payment Received", body: nil)
        )
        expect(eventTitleOnly.error == nil && eventTitleOnly.payloads.isEmpty, "ForwardEvent(title-only, [empty]) skips empty placeholder")
        let eventRes = await ImcodesShortcutClient.forwardEvent(
            category: .transaction,
            sender: "Bank",
            title: "Payment Received",
            body: nil,
            tag: nil,
            attachments: eventTitleOnly.payloads,
            fallbackDeviceName: "iPhone",
            loadCredentials: { attCreds },
            transport: { _ in eventHits.append { $0 += 1 }; return (okEventJson, 200) }
        )
        expect(eventRes.ok && eventHits.get() == 1, "ForwardEvent(title-only, [empty]) forwards once")

        // ForwardEvent: blank title and blank body + [empty] -> rejects attachmentEmpty.
        let eventBlankRes = ImcodesSmsForwarder.resolveAttachmentInputs(
            [rawAtt("empty.txt", .empty)],
            for: .forwardEvent(title: "   ", body: "  ")
        )
        expect(eventBlankRes.error?.outcome == .attachmentEmpty, "ForwardEvent(blank title & body, [empty]) rejects attachmentEmpty")

        // SendMedia: prompt "hi" + [empty] -> MUST reject attachmentEmpty with 0 HTTP calls.
        let mediaHits = TestLockedBox(0)
        let mediaEmptyRes = ImcodesSmsForwarder.resolveAttachmentInputs(
            [rawAtt("empty.jpg", .empty)],
            for: .sendMedia(prompt: "hi")
        )
        expect(mediaEmptyRes.error?.outcome == .attachmentEmpty && mediaHits.get() == 0, "SendMedia([empty], prompt: 'hi') rejects attachmentEmpty with 0 HTTP calls")

        let p = passed.get()
        let f = failed.get()
        print("ImcodesSuperAssistantTests: \(p) passed, \(f) failed")
        if f > 0 { exit(1) }
    }
}
