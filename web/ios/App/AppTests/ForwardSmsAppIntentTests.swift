import Foundation

final class LockedBox<Value>: @unchecked Sendable {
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

    func update(_ transform: (inout Value) -> Void) {
        lock.lock()
        transform(&storage)
        lock.unlock()
    }
}

@main
struct ForwardSmsAppIntentTests {
    static let failures = LockedBox(0)
    static let passed = LockedBox(0)

    static func expect(_ condition: Bool, _ message: String) {
        if condition {
            passed.set(passed.get() + 1)
        } else {
            failures.set(failures.get() + 1)
            fputs("FAIL: \(message)\n", stderr)
        }
    }

    static func makeSuiteDefaults(_ name: String) -> UserDefaults {
        let suite = UserDefaults(suiteName: name)!
        suite.removePersistentDomain(forName: name)
        return suite
    }

    static func main() async {
        let secretToken = "imk_test_secret_token_9876543210"
        let creds = ImcodesSmsCredentials(
            serverUrl: "https://im.example.test///",
            apiKey: secretToken,
            userId: "u_test_1"
        )
        let suiteName = "com.im.codes.sms-forwarder-tests.\(UUID().uuidString)"
        let defaults = makeSuiteDefaults(suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        // 1. Stable device ID persisted across calls.
        let id1 = ImcodesSmsForwarder.stableDeviceId(defaults: defaults)
        let id2 = ImcodesSmsForwarder.stableDeviceId(defaults: defaults)
        expect(id1.hasPrefix("ios_"), "deviceId should start with ios_")
        expect(id1 == id2, "deviceId must stay stable across calls")

        // 2. Valid payload serialization & URL/headers check.
        let capturedRequest = LockedBox<URLRequest?>(nil)
        let okResult = await ImcodesSmsForwarder.forward(
            sender: "  10086  ",
            body: "  Test billing alert  ",
            deviceName: "  Work Phone  ",
            loadCredentials: { creds },
            transport: { req in
                capturedRequest.set(req)
                let json = #"{"ok":true,"accepted":1,"duplicates":0,"filteredOtp":0,"filteredByFilter":0}"#
                return (Data(json.utf8), 200)
            },
            defaults: defaults,
            nowMs: { 1700000000123 }
        )
        let req = capturedRequest.get()
        expect(okResult.ok && okResult.outcome == .forwarded, "accepted=1 should succeed as forwarded")
        expect(req?.httpMethod == "POST", "method must be POST")
        expect(req?.url?.absoluteString == "https://im.example.test/api/mobile-assistant/sms/ingest", "ingest URL normalized cleanly")
        expect(req?.value(forHTTPHeaderField: "Authorization") == "Bearer \(secretToken)", "Bearer header set")
        expect(req?.value(forHTTPHeaderField: "Content-Type") == "application/json", "Content-Type JSON set")
        expect((req?.timeoutInterval ?? 0) == 12, "timeout must be 12s")
        if let bodyData = req?.httpBody,
           let obj = try? JSONSerialization.jsonObject(with: bodyData) as? [String: Any],
           let messages = obj["messages"] as? [[String: Any]],
           let msg = messages.first {
            expect(obj["deviceId"] as? String == id1, "payload deviceId matches stable ID")
            expect(obj["deviceName"] as? String == "Work Phone", "payload deviceName trimmed")
            expect(obj["source"] as? String == "ios_shortcut", "payload source is ios_shortcut")
            expect(msg["sender"] as? String == "10086", "sender trimmed")
            expect(msg["body"] as? String == "Test billing alert", "body trimmed")
            expect((msg["receivedAtMs"] as? NSNumber)?.int64Value == 1700000000123, "receivedAtMs encoded")
        } else {
            expect(false, "encoded JSON payload must contain messages[0]")
        }

        // 3. Empty/whitespace body rejected without HTTP call.
        let transportCalled = LockedBox(false)
        let emptyRes = await ImcodesSmsForwarder.forward(
            sender: "10086",
            body: "   \n\t  ",
            deviceName: nil,
            loadCredentials: { creds },
            transport: { _ in
                transportCalled.set(true)
                return (Data(), 200)
            },
            defaults: defaults
        )
        expect(!emptyRes.ok && emptyRes.outcome == .emptyBody && !transportCalled.get(), "empty body rejected with zero HTTP calls")

        // 4. Missing credentials returns clean sign-in prompt without HTTP call.
        let unauthRes = await ImcodesSmsForwarder.forward(
            sender: "10086",
            body: "hello",
            deviceName: nil,
            loadCredentials: { nil },
            transport: { _ in
                transportCalled.set(true)
                return (Data(), 200)
            },
            defaults: defaults
        )
        expect(!unauthRes.ok && unauthRes.outcome == .notSignedIn && !transportCalled.get(), "missing creds rejected cleanly")

        // 5. Clamping oversized sender (>128), body (>2000), and blank sender -> Unknown.
        let longSender = String(repeating: "A", count: 200)
        let longBody = String(repeating: "中", count: 2_500)
        let clampedReq = ImcodesSmsForwarder.buildRequest(
            credentials: creds,
            sender: longSender,
            body: longBody,
            deviceId: id1,
            deviceName: nil,
            fallbackDeviceName: "iPhone",
            receivedAtMs: 1700000000000
        )
        switch clampedReq {
        case .success(let built):
            if let bodyData = built.httpBody,
               let obj = try? JSONSerialization.jsonObject(with: bodyData) as? [String: Any],
               let messages = obj["messages"] as? [[String: Any]],
               let msg = messages.first {
                expect((msg["sender"] as? String)?.count == 128, "sender clamped to 128 chars")
                expect((msg["body"] as? String)?.count == 2_000, "body clamped to 2000 chars")
                expect(obj["deviceName"] as? String == "iPhone", "blank deviceName falls back cleanly")
            } else {
                expect(false, "clamped request JSON decode failed")
            }
        case .failure:
            expect(false, "clamped request should succeed")
        }
        expect(ImcodesSmsForwarder.normalizeSender("   ") == "Unknown", "blank sender defaults to Unknown")

        // 6. HTTP self-hosted LAN URL allowed; invalid schemes/userinfo rejected.
        expect(ImcodesSmsForwarder.resolveIngestURL(serverUrl: "http://192.168.1.10:3000/")?.absoluteString == "http://192.168.1.10:3000/api/mobile-assistant/sms/ingest", "LAN HTTP allowed")
        expect(ImcodesSmsForwarder.resolveIngestURL(serverUrl: "ftp://example.com") == nil, "non-http scheme rejected")
        expect(ImcodesSmsForwarder.resolveIngestURL(serverUrl: "https://user:pass@example.com") == nil, "embedded credentials rejected")

        // 7. Duplicate & filtered responses (filteredOtp + filteredByFilter).
        let dupRes = ImcodesSmsForwarder.interpretResponse(
            statusCode: 200,
            data: Data(#"{"ok":true,"accepted":0,"duplicates":1,"filteredOtp":0,"filteredByFilter":0}"#.utf8),
            secretApiKey: secretToken
        )
        expect(dupRes.ok && dupRes.outcome == .duplicate && dupRes.duplicates == 1, "duplicate outcome")

        let otpRes = ImcodesSmsForwarder.interpretResponse(
            statusCode: 200,
            data: Data(#"{"ok":true,"accepted":0,"duplicates":0,"filteredOtp":1,"filteredByFilter":0}"#.utf8),
            secretApiKey: secretToken
        )
        expect(otpRes.ok && otpRes.outcome == .filtered && otpRes.filteredCount == 1, "filteredOtp outcome")

        let ruleRes = ImcodesSmsForwarder.interpretResponse(
            statusCode: 200,
            data: Data(#"{"ok":true,"accepted":0,"duplicates":0,"filteredOtp":0,"filteredByFilter":2}"#.utf8),
            secretApiKey: secretToken
        )
        expect(ruleRes.ok && ruleRes.outcome == .filtered && ruleRes.filteredCount == 2, "filteredByFilter outcome")

        // 8. 401 and 500 errors NEVER leak Bearer tokens (even repeated/distinct ones).
        let unauth401 = ImcodesSmsForwarder.interpretResponse(
            statusCode: 401,
            data: Data(#"{"ok":false,"error":"bad key \#(secretToken)"}"#.utf8),
            secretApiKey: secretToken
        )
        expect(!unauth401.ok && unauth401.outcome == .unauthorized && !unauth401.dialog.contains(secretToken), "401 never leaks apiKey")

        let err500 = ImcodesSmsForwarder.interpretResponse(
            statusCode: 500,
            data: Data(#"{"ok":false,"error":"first Bearer tok_one_123 second Bearer tok_two_456 key \#(secretToken)"}"#.utf8),
            secretApiKey: secretToken
        )
        expect(
            !err500.ok
                && err500.outcome == .failed
                && !err500.dialog.contains(secretToken)
                && !err500.dialog.contains("tok_one_123")
                && !err500.dialog.contains("tok_two_456"),
            "500 redacts apiKey and all Bearer tokens"
        )
        expect(err500.dialog.contains("[redacted]"), "server error redacts leaked token")

        // 9. Network throw redacts token.
        struct FakeErr: LocalizedError {
            let msg: String
            var errorDescription: String? { msg }
        }
        let netRes = await ImcodesSmsForwarder.forward(
            sender: "10086",
            body: "hi",
            deviceName: nil,
            loadCredentials: { creds },
            transport: { _ in throw FakeErr(msg: "timeout with \(secretToken)") },
            defaults: defaults
        )
        expect(!netRes.ok && netRes.outcome == .failed && !netRes.dialog.contains(secretToken), "network error never leaks apiKey")

        // 10. Non-JSON, empty 204, missing ok, ok:false, and all-zero 200 responses must fail cleanly without echoing raw bodies.
        let htmlRes = ImcodesSmsForwarder.interpretResponse(
            statusCode: 200,
            data: Data("<!doctype html><html><body>raw secret \(secretToken)</body></html>".utf8),
            secretApiKey: secretToken
        )
        expect(!htmlRes.ok && htmlRes.outcome == .failed && !htmlRes.dialog.contains("doctype") && !htmlRes.dialog.contains(secretToken), "200 HTML fails without raw body")

        let empty204Res = ImcodesSmsForwarder.interpretResponse(
            statusCode: 204,
            data: Data(),
            secretApiKey: secretToken
        )
        expect(!empty204Res.ok && empty204Res.outcome == .failed, "204 empty response fails")

        let missingOkRes = ImcodesSmsForwarder.interpretResponse(
            statusCode: 200,
            data: Data(#"{"accepted":1,"duplicates":0,"filteredOtp":0,"filteredByFilter":0}"#.utf8),
            secretApiKey: secretToken
        )
        expect(!missingOkRes.ok && missingOkRes.outcome == .failed, "missing ok field fails")

        let okFalseRes = ImcodesSmsForwarder.interpretResponse(
            statusCode: 200,
            data: Data(#"{"ok":false,"error":"rule denied Bearer raw_tok_999"}"#.utf8),
            secretApiKey: secretToken
        )
        expect(!okFalseRes.ok && okFalseRes.outcome == .failed && !okFalseRes.dialog.contains("raw_tok_999"), "ok:false fails and redacts token")

        let allZeroRes = ImcodesSmsForwarder.interpretResponse(
            statusCode: 200,
            data: Data(#"{"ok":true,"accepted":0,"duplicates":0,"filteredOtp":0,"filteredByFilter":0}"#.utf8),
            secretApiKey: secretToken
        )
        expect(!allZeroRes.ok && allZeroRes.outcome == .failed, "all-zero 200 response fails")

        let malformedJsonRes = ImcodesSmsForwarder.interpretResponse(
            statusCode: 200,
            data: Data("{not json".utf8),
            secretApiKey: secretToken
        )
        expect(!malformedJsonRes.ok && malformedJsonRes.outcome == .failed && !malformedJsonRes.dialog.contains("not json"), "malformed JSON fails without raw body")

        let negativeCountRes = ImcodesSmsForwarder.interpretResponse(
            statusCode: 200,
            data: Data(#"{"ok":true,"accepted":-1,"duplicates":0,"filteredOtp":0,"filteredByFilter":0}"#.utf8),
            secretApiKey: secretToken
        )
        expect(!negativeCountRes.ok && negativeCountRes.outcome == .failed, "negative count without positive result fails")

        // 11. Concurrent first-time stableDeviceId calls on fresh defaults must all return one identical persisted ID.
        let concurrentSuiteName = "com.im.codes.sms-forwarder-concurrent.\(UUID().uuidString)"
        let concurrentDefaults = makeSuiteDefaults(concurrentSuiteName)
        defer { concurrentDefaults.removePersistentDomain(forName: concurrentSuiteName) }

        let resolvedIds = await withTaskGroup(of: String.self) { group in
            for _ in 0..<32 {
                group.addTask {
                    let d = UserDefaults(suiteName: concurrentSuiteName)!
                    return ImcodesSmsForwarder.stableDeviceId(defaults: d)
                }
            }
            var collected: [String] = []
            for await value in group {
                collected.append(value)
            }
            return collected
        }
        let persistedId = concurrentDefaults.string(forKey: ImcodesSmsForwarder.deviceIdDefaultsKey) ?? ""
        expect(resolvedIds.count == 32, "all 32 concurrent calls completed")
        expect(Set(resolvedIds).count == 1 && resolvedIds.first == persistedId && persistedId.hasPrefix("ios_"), "concurrent first-time deviceId initialization returns single persisted ID")

        let passedCount = passed.get()
        let failureCount = failures.get()
        print("ForwardSmsAppIntentTests: \(passedCount) passed, \(failureCount) failed")
        if failureCount > 0 { exit(1) }
    }
}
