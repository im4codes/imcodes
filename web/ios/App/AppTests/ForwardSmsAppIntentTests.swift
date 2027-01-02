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
            expect(obj["deviceId"] == nil, "unregistered deviceId must be omitted on JSON path")
            expect(obj["deviceName"] == nil, "deviceName belongs inside messages[0], not top level")
            expect(obj["source"] as? String == "ios_shortcut", "payload source is ios_shortcut")
            expect(msg["sender"] as? String == "10086", "sender trimmed")
            expect(msg["body"] as? String == "Test billing alert", "body trimmed")
            expect(msg["deviceName"] as? String == "Work Phone", "messages[0].deviceName trimmed")
            expect((msg["receivedAtMs"] as? NSNumber)?.int64Value == 1700000000123, "receivedAtMs encoded")
        } else {
            expect(false, "encoded JSON payload must contain messages[0]")
        }

        // 2b. Explicit registeredDeviceId IS forwarded when provided.
        let regCaptured = LockedBox<URLRequest?>(nil)
        let regRes = await ImcodesSmsForwarder.forward(
            sender: "10086",
            body: "Registered phone",
            deviceName: "Office iPhone",
            registeredDeviceId: "dev_reg_001",
            loadCredentials: { creds },
            transport: { req in
                regCaptured.set(req)
                return (Data(#"{"ok":true,"accepted":1,"duplicates":0,"filteredOtp":0,"filteredByFilter":0}"#.utf8), 200)
            },
            defaults: defaults,
            nowMs: { 1700000000124 }
        )
        expect(regRes.ok && regRes.outcome == .forwarded, "registeredDeviceId request succeeds")
        if let regData = regCaptured.get()?.httpBody,
           let obj = try? JSONSerialization.jsonObject(with: regData) as? [String: Any] {
            expect(obj["deviceId"] as? String == "dev_reg_001", "explicit registeredDeviceId is sent")
        } else {
            expect(false, "registeredDeviceId JSON decode failed")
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
                expect((msg["sender"] as? String)?.utf16.count == 128, "sender clamped to 128 UTF-16 units")
                expect((msg["body"] as? String)?.utf16.count == 2_000, "body clamped to 2000 UTF-16 units")
                expect(msg["deviceName"] as? String == "iPhone", "blank deviceName falls back cleanly inside messages[0]")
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

        // 12. Header sanitization (CRLF / quote / path traversal / MIME injection).
        let dirtyName = "a/b/..\\invoice\"\r\nX-Injected: 1; evil.pdf"
        let cleanName = ImcodesSmsForwarder.sanitizeAttachmentFilename(dirtyName)
        expect(
            !cleanName.contains("\r")
                && !cleanName.contains("\n")
                && !cleanName.contains("\"")
                && !cleanName.contains(";")
                && !cleanName.contains("/")
                && !cleanName.contains("\\")
                && cleanName.hasSuffix(".pdf"),
            "filename strips path segments, quotes, semicolons, and CRLF"
        )
        expect(ImcodesSmsForwarder.sanitizeAttachmentFilename("   ..  ") == "attachment", "dot-only filename falls back cleanly")
        let longName = String(repeating: "x", count: 220) + ".pdf"
        let clampedName = ImcodesSmsForwarder.sanitizeAttachmentFilename(longName)
        expect(clampedName.count == 180 && clampedName.hasSuffix(".pdf"), "filename clamped preserving extension")
        expect(ImcodesSmsForwarder.sanitizeMimeType("text/plain; charset=utf-8") == "text/plain", "mime strips charset param")
        expect(ImcodesSmsForwarder.sanitizeMimeType("image/png\r\nX-Bad: 1") == "application/octet-stream", "injected mime falls back to octet-stream")
        expect(ImcodesSmsForwarder.sanitizeMimeType("not a mime") == "application/octet-stream", "invalid mime falls back to octet-stream")

        // 13. Text + 1 attachment builds valid RFC 7578 multipart/form-data with 45s timeout.
        let pdfBytes = Data("%PDF-1.4 receipt".utf8)
        let mpCaptured = LockedBox<URLRequest?>(nil)
        let mpOneRes = await ImcodesSmsForwarder.forward(
            sender: "Bank",
            body: "Receipt attached",
            attachments: [
                ImcodesSmsAttachmentPayload(filename: "dir/foo\"\r\nX-Bad: 1.pdf", mimeType: "application/pdf\r\nX-Evil: 2", data: pdfBytes),
            ],
            deviceName: "iPhone 17",
            loadCredentials: { creds },
            transport: { req in
                mpCaptured.set(req)
                let json = #"{"ok":true,"accepted":1,"attachmentsAccepted":1,"duplicates":0,"filteredOtp":0,"filteredByFilter":0}"#
                return (Data(json.utf8), 200)
            },
            defaults: defaults,
            nowMs: { 1700000000456 }
        )
        let mpReq = mpCaptured.get()
        expect(mpOneRes.ok && mpOneRes.outcome == .forwarded && mpOneRes.attachmentsAccepted == 1, "text + 1 attachment succeeds")
        expect(mpOneRes.dialog.contains("1 attachment"), "single attachment dialog mentions 1 attachment")
        expect((mpReq?.timeoutInterval ?? 0) == 45, "multipart timeout must be 45s")
        let mpCT = mpReq?.value(forHTTPHeaderField: "Content-Type") ?? ""
        expect(mpCT.hasPrefix("multipart/form-data; boundary=Boundary-"), "multipart content-type includes Boundary-")
        if let mpBody = mpReq?.httpBody, let mpText = String(data: mpBody, encoding: .utf8) {
            let boundary = String(mpCT.dropFirst("multipart/form-data; boundary=".count))
            expect(mpText.contains("--\(boundary)\r\n"), "multipart uses opening boundary with CRLF")
            expect(mpText.contains("--\(boundary)--\r\n"), "multipart uses closing boundary with CRLF")
            expect(mpText.contains("Content-Disposition: form-data; name=\"payload\"\r\n"), "payload part present")
            expect(mpText.contains("Content-Type: application/json; charset=utf-8\r\n\r\n"), "payload part JSON content-type present")
            expect(mpText.contains("\"body\":\"Receipt attached\""), "payload JSON body matches")
            expect(mpText.contains("\"source\":\"ios_shortcut\""), "payload JSON source matches")
            expect(!mpText.contains("\"deviceId\""), "unregistered deviceId omitted on multipart path")
            expect(mpText.contains("\"deviceName\":\"iPhone 17\""), "multipart messages[0].deviceName preserved")
            expect(mpText.contains("Content-Disposition: form-data; name=\"attachments\"; filename=\""), "attachments part present")
            expect(!mpText.contains("\r\nX-Bad:"), "header injection blocked in filename")
            expect(!mpText.contains("\r\nX-Evil:"), "header injection blocked in mimeType")
            expect(mpText.contains("%PDF-1.4 receipt"), "attachment bytes present verbatim")
        } else {
            expect(false, "multipart body must be readable")
        }

        // 14. Standalone files (empty/nil body + 2 binary attachments) succeed with body="".
        let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0xFF])
        let xlsxBytes = Data([0x50, 0x4B, 0x03, 0x04, 0x14, 0x00, 0x01, 0x02])
        let mpTwoCaptured = LockedBox<URLRequest?>(nil)
        let mpTwoRes = await ImcodesSmsForwarder.forward(
            sender: nil,
            body: nil,
            attachments: [
                ImcodesSmsAttachmentPayload(filename: "shot.png", mimeType: "image/png", data: pngBytes),
                ImcodesSmsAttachmentPayload(filename: "report.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", data: xlsxBytes),
            ],
            deviceName: nil,
            loadCredentials: { creds },
            transport: { req in
                mpTwoCaptured.set(req)
                let json = #"{"ok":true,"accepted":1,"attachmentsAccepted":2,"duplicates":0,"filteredOtp":0,"filteredByFilter":0}"#
                return (Data(json.utf8), 200)
            },
            defaults: defaults,
            nowMs: { 1700000000789 }
        )
        expect(mpTwoRes.ok && mpTwoRes.outcome == .forwarded && mpTwoRes.attachmentsAccepted == 2, "standalone 2 attachments with nil body succeed")
        expect(mpTwoRes.dialog.contains("2 attachments"), "multi-attachment dialog reports count")
        if let mpTwoBody = mpTwoCaptured.get()?.httpBody {
            expect(mpTwoBody.range(of: pngBytes) != nil && mpTwoBody.range(of: xlsxBytes) != nil, "binary PNG and XLSX bytes preserved intact")
            let asciiView = String(decoding: mpTwoBody, as: UTF8.self)
            expect(asciiView.contains("\"body\":\"\""), "nil body encodes as empty string when attachments present")
            expect(asciiView.contains("\"sender\":\"Unknown\""), "nil sender defaults to Unknown")
        } else {
            expect(false, "standalone multipart body missing")
        }

        // 15. Empty body (nil & whitespace) + empty attachments rejected without HTTP call.
        let zeroHttpCalled = LockedBox(false)
        let nilBothRes = await ImcodesSmsForwarder.forward(
            sender: "10086",
            body: nil,
            attachments: [],
            deviceName: nil,
            loadCredentials: { creds },
            transport: { _ in
                zeroHttpCalled.set(true)
                return (Data(), 200)
            },
            defaults: defaults
        )
        expect(!nilBothRes.ok && nilBothRes.outcome == .emptyBody && !zeroHttpCalled.get(), "nil body + empty attachments rejected with 0 HTTP calls")

        // 16. Exactly 5 attachments succeeds; >5, 0-byte, >15 MiB, >25 MiB total, and 25 MiB raw + framing overhead fail locally.
        let small = ImcodesSmsAttachmentPayload(filename: "a.bin", mimeType: "application/octet-stream", data: Data([1, 2, 3]))
        let fiveFiles = Array(repeating: small, count: 5)
        let fiveRes = await ImcodesSmsForwarder.forward(
            sender: "10086",
            body: "",
            attachments: fiveFiles,
            deviceName: nil,
            loadCredentials: { creds },
            transport: { _ in
                let json = #"{"ok":true,"accepted":1,"attachmentsAccepted":5,"duplicates":0,"filteredOtp":0,"filteredByFilter":0}"#
                return (Data(json.utf8), 200)
            },
            defaults: defaults
        )
        expect(fiveRes.ok && fiveRes.outcome == .forwarded && fiveRes.attachmentsAccepted == 5, "exactly 5 attachments allowed")

        let sixFiles = Array(repeating: small, count: 6)
        let sixRes = await ImcodesSmsForwarder.forward(
            sender: "10086",
            body: "hi",
            attachments: sixFiles,
            deviceName: nil,
            loadCredentials: { creds },
            transport: { _ in zeroHttpCalled.set(true); return (Data(), 200) },
            defaults: defaults
        )
        expect(!sixRes.ok && sixRes.outcome == .tooManyAttachments && !zeroHttpCalled.get(), "6 attachments rejected locally")

        let zeroByteRes = await ImcodesSmsForwarder.forward(
            sender: "10086",
            body: "hi",
            attachments: [ImcodesSmsAttachmentPayload(filename: "empty.pdf", mimeType: "application/pdf", data: Data())],
            deviceName: nil,
            loadCredentials: { creds },
            transport: { _ in zeroHttpCalled.set(true); return (Data(), 200) },
            defaults: defaults
        )
        expect(!zeroByteRes.ok && zeroByteRes.outcome == .attachmentEmpty && !zeroHttpCalled.get(), "0-byte attachment rejected locally")

        let over15MiB = Data(count: ImcodesSmsForwarder.maxAttachmentBytes + 1)
        let bigOneRes = await ImcodesSmsForwarder.forward(
            sender: "10086",
            body: "hi",
            attachments: [ImcodesSmsAttachmentPayload(filename: "big.bin", mimeType: "application/octet-stream", data: over15MiB)],
            deviceName: nil,
            loadCredentials: { creds },
            transport: { _ in zeroHttpCalled.set(true); return (Data(), 200) },
            defaults: defaults
        )
        expect(!bigOneRes.ok && bigOneRes.outcome == .attachmentTooLarge && !zeroHttpCalled.get(), "15 MiB + 1 attachment rejected locally")

        let thirteenMiB = Data(count: 13 * 1024 * 1024)
        let overTotalRes = await ImcodesSmsForwarder.forward(
            sender: "10086",
            body: "hi",
            attachments: [
                ImcodesSmsAttachmentPayload(filename: "p1.bin", mimeType: "application/octet-stream", data: thirteenMiB),
                ImcodesSmsAttachmentPayload(filename: "p2.bin", mimeType: "application/octet-stream", data: thirteenMiB),
            ],
            deviceName: nil,
            loadCredentials: { creds },
            transport: { _ in zeroHttpCalled.set(true); return (Data(), 200) },
            defaults: defaults
        )
        expect(!overTotalRes.ok && overTotalRes.outcome == .attachmentTooLarge && !zeroHttpCalled.get(), "2 files totaling >25 MiB rejected locally")

        let exact10 = Data(count: 10 * 1024 * 1024)
        let exact15 = Data(count: 15 * 1024 * 1024)
        let exactFramingOverRes = await ImcodesSmsForwarder.forward(
            sender: "10086",
            body: "hi",
            attachments: [
                ImcodesSmsAttachmentPayload(filename: "p1.bin", mimeType: "application/octet-stream", data: exact10),
                ImcodesSmsAttachmentPayload(filename: "p2.bin", mimeType: "application/octet-stream", data: exact15),
            ],
            deviceName: nil,
            loadCredentials: { creds },
            transport: { _ in zeroHttpCalled.set(true); return (Data(), 200) },
            defaults: defaults
        )
        expect(!exactFramingOverRes.ok && exactFramingOverRes.outcome == .attachmentTooLarge && !zeroHttpCalled.get(), "raw 25 MiB + framing exceeding server 25 MiB limit rejected locally")

        // 17. Attachment error redacts secret API key.
        let attErrRes = ImcodesSmsForwarder.interpretResponse(
            statusCode: 413,
            data: Data(#"{"ok":false,"error":"payload too large Bearer \#(secretToken)"}"#.utf8),
            secretApiKey: secretToken
        )
        expect(!attErrRes.ok && attErrRes.outcome == .failed && !attErrRes.dialog.contains(secretToken) && attErrRes.dialog.contains("[redacted]"), "413 error redacts secret token")

        // 18. Filtered and duplicate responses preserve attachmentsAccepted metadata without claiming forwarded.
        let dupAttRes = ImcodesSmsForwarder.interpretResponse(
            statusCode: 200,
            data: Data(#"{"ok":true,"accepted":0,"attachmentsAccepted":0,"duplicates":1,"filteredOtp":0,"filteredByFilter":0}"#.utf8),
            secretApiKey: secretToken
        )
        expect(dupAttRes.ok && dupAttRes.outcome == .duplicate && dupAttRes.attachmentsAccepted == 0, "duplicate response with attachmentsAccepted=0")

        // 19. UTF-16 clamping boundaries (matching JS String.length without splitting surrogate pairs/emoji clusters).
        let exactBody2000 = String(repeating: "a", count: 1_998) + "📷"
        let overBody2001 = String(repeating: "a", count: 1_999) + "📷"
        let exactSender128 = String(repeating: "a", count: 126) + "📷"
        let overSender129 = String(repeating: "a", count: 127) + "📷"
        let exactDev80 = String(repeating: "a", count: 78) + "📷"
        let overDev81 = String(repeating: "a", count: 79) + "📷"
        let emojiFile = String(repeating: "x", count: 176) + "📷.pdf"

        expect(ImcodesSmsForwarder.normalizeBody(exactBody2000) == exactBody2000, "1998 'a' + camera emoji (2000 UTF-16) kept intact")
        let clampedOverBody = ImcodesSmsForwarder.normalizeBody(overBody2001) ?? ""
        expect(clampedOverBody.utf16.count == 1_999 && !clampedOverBody.contains("📷"), "1999 'a' + camera emoji clamped to 1999 UTF-16 without splitting surrogate pair")
        expect(ImcodesSmsForwarder.normalizeSender(exactSender128) == exactSender128, "126 'a' + camera emoji (128 UTF-16) kept intact")
        let clampedOverSender = ImcodesSmsForwarder.normalizeSender(overSender129)
        expect(clampedOverSender.utf16.count == 127 && !clampedOverSender.contains("📷"), "127 'a' + camera emoji clamped to 127 UTF-16 without splitting surrogate pair")
        expect(ImcodesSmsForwarder.normalizeDeviceName(exactDev80) == exactDev80, "78 'a' + camera emoji (80 UTF-16) kept intact")
        let clampedOverDev = ImcodesSmsForwarder.normalizeDeviceName(overDev81)
        expect(clampedOverDev.utf16.count == 79 && !clampedOverDev.contains("📷"), "79 'a' + camera emoji clamped to 79 UTF-16 without splitting surrogate pair")
        let clampedEmojiFile = ImcodesSmsForwarder.sanitizeAttachmentFilename(emojiFile)
        expect(clampedEmojiFile.utf16.count <= 180 && clampedEmojiFile.hasSuffix(".pdf") && !clampedEmojiFile.contains("📷"), "emoji filename clamped by UTF-16 preserving extension")

        // Verify multipart & JSON wire payloads with boundary emoji values omit deviceId and stay <= server UTF-16 limits.
        let emojiMpReq = ImcodesSmsForwarder.buildRequest(
            credentials: creds,
            sender: overSender129,
            body: overBody2001,
            attachments: [ImcodesSmsAttachmentPayload(filename: "receipt.pdf", mimeType: "application/pdf", data: pdfBytes)],
            deviceId: nil,
            deviceName: overDev81,
            receivedAtMs: 1700000000999,
            boundary: "Boundary-Test-123"
        )
        switch emojiMpReq {
        case .success(let built):
            if let mpData = built.httpBody,
               let mpStr = String(data: mpData, encoding: .utf8),
               let startRange = mpStr.range(of: "Content-Type: application/json; charset=utf-8\r\n\r\n"),
               let endRange = mpStr.range(of: "\r\n--Boundary-Test-123\r\nContent-Disposition: form-data; name=\"attachments\"") {
                let jsonStr = String(mpStr[startRange.upperBound..<endRange.lowerBound])
                if let jsonObj = try? JSONSerialization.jsonObject(with: Data(jsonStr.utf8)) as? [String: Any],
                   let msgs = jsonObj["messages"] as? [[String: Any]],
                   let m0 = msgs.first {
                    expect(jsonObj["deviceId"] == nil, "multipart emoji payload omits unregistered deviceId")
                    expect((m0["sender"] as? String)?.utf16.count == 127, "multipart sender <= 128 UTF-16")
                    expect((m0["body"] as? String)?.utf16.count == 1_999, "multipart body <= 2000 UTF-16")
                    expect((m0["deviceName"] as? String)?.utf16.count == 79, "multipart deviceName <= 80 UTF-16")
                } else {
                    expect(false, "failed to decode multipart payload JSON")
                }
            } else {
                expect(false, "failed to locate multipart payload JSON part")
            }
        case .failure:
            expect(false, "emoji multipart buildRequest should succeed")
        }

        // Optional fixture dump for cross-language Node/server contract test (when SMS_FIXTURE_OUT is set).
        if let fixturePath = ProcessInfo.processInfo.environment["SMS_FIXTURE_OUT"], !fixturePath.isEmpty {
            func extractJsonString(_ reqRes: ImcodesSmsBuildRequestResult, boundary: String? = nil) -> String {
                guard case .success(let r) = reqRes, let d = r.httpBody else { return "" }
                if let b = boundary,
                   let s = String(data: d, encoding: .utf8),
                   let sr = s.range(of: "Content-Type: application/json; charset=utf-8\r\n\r\n"),
                   let er = s.range(of: "\r\n--\(b)\r\nContent-Disposition: form-data; name=\"attachments\"") {
                    return String(s[sr.upperBound..<er.lowerBound])
                }
                return String(data: d, encoding: .utf8) ?? ""
            }
            let b = "Boundary-Fixture"
            let fixtures: [String: String] = [
                "textOnly": extractJsonString(ImcodesSmsForwarder.buildRequest(credentials: creds, sender: overSender129, body: overBody2001, deviceName: overDev81, receivedAtMs: 1700000001000)),
                "textAndPdf": extractJsonString(ImcodesSmsForwarder.buildRequest(credentials: creds, sender: exactSender128, body: exactBody2000, attachments: [ImcodesSmsAttachmentPayload(filename: "r.pdf", mimeType: "application/pdf", data: pdfBytes)], deviceName: exactDev80, receivedAtMs: 1700000002000, boundary: b), boundary: b),
                "emptyBodyAndPdf": extractJsonString(ImcodesSmsForwarder.buildRequest(credentials: creds, sender: "Bank", body: nil, attachments: [ImcodesSmsAttachmentPayload(filename: "r.pdf", mimeType: "application/pdf", data: pdfBytes)], deviceName: "My iPhone", receivedAtMs: 1700000003000, boundary: b), boundary: b),
            ]
            if let out = try? JSONSerialization.data(withJSONObject: fixtures, options: [.sortedKeys]) {
                try? out.write(to: URL(fileURLWithPath: fixturePath))
            }
        }

        // 20. Action-level policy + raw input limits + mock-transport forwarding matrix.
        let okSmsJson = Data(#"{"ok":true,"accepted":1,"attachmentsAccepted":0,"duplicates":0,"filteredOtp":0,"filteredByFilter":0}"#.utf8)
        let okSmsAttJson = Data(#"{"ok":true,"accepted":1,"attachmentsAccepted":1,"duplicates":0,"filteredOtp":0,"filteredByFilter":0}"#.utf8)
        let validBytes = Data("hello".utf8)
        func makeInput(
            _ filename: String,
            mimeType: String? = "text/plain",
            outcome: ImcodesSmsAttachmentReadOutcome,
            counter: LockedBox<Int>? = nil
        ) -> ImcodesSmsRawAttachmentInput {
            ImcodesSmsRawAttachmentInput(filename: filename, mimeType: mimeType) { _, _ in
                counter?.update { $0 += 1 }
                return outcome
            }
        }

        // 20a. Text-only ForwardSms entrypoint sends pure JSON with valid body and rejects empty/blank bodies with 0 HTTP calls.
        let smsOnlyHits = LockedBox(0)
        let smsOnlyContentType = LockedBox("")
        let smsOnlyRes = await ImcodesSmsForwarder.forwardSmsOnly(
            sender: "10086",
            body: "Hello SMS",
            deviceName: nil,
            loadCredentials: { creds },
            transport: { req in
                smsOnlyHits.update { $0 += 1 }
                smsOnlyContentType.set(req.value(forHTTPHeaderField: "Content-Type") ?? "")
                return (okSmsJson, 200)
            },
            defaults: defaults
        )
        expect(
            smsOnlyRes.ok
                && smsOnlyHits.get() == 1
                && smsOnlyContentType.get().hasPrefix("application/json"),
            "forwardSmsOnly(valid body) sends pure JSON once"
        )

        for blankBody in [nil, "", "   \r\n\t "] as [String?] {
            let blankHits = LockedBox(0)
            let credCalls = LockedBox(0)
            let blankRes = await ImcodesSmsForwarder.forwardSmsOnly(
                sender: "10086",
                body: blankBody,
                deviceName: nil,
                loadCredentials: {
                    credCalls.update { $0 += 1 }
                    return creds
                },
                transport: { _ in
                    blankHits.update { $0 += 1 }
                    return (okSmsJson, 200)
                },
                defaults: defaults
            )
            expect(
                !blankRes.ok
                    && blankRes.outcome == .emptyBody
                    && blankRes.dialog == "SMS message cannot be empty."
                    && !blankRes.dialog.lowercased().contains("attachment")
                    && blankHits.get() == 0
                    && credCalls.get() == 0,
                "forwardSmsOnly(\(String(describing: blankBody))) rejects pure SMS empty error with 0 HTTP calls"
            )
        }

        // 20b. Remaining attachment-bearing actions (sendMessage / forwardEvent) skip empty placeholders and keep valid attachments.
        let sendEmptyHits = LockedBox(0)
        let sendResolvedEmpty = ImcodesSmsForwarder.resolveAttachmentInputs(
            [makeInput("placeholder.txt", outcome: .empty)],
            for: .sendMessage(message: "Hello message")
        )
        expect(sendResolvedEmpty.error == nil && sendResolvedEmpty.payloads.isEmpty, "sendMessage(valid text, [empty]) resolves to []")
        let sendEmptyFwd = await ImcodesSmsForwarder.forward(
            sender: "10086",
            body: "Hello message",
            attachments: sendResolvedEmpty.payloads,
            deviceName: nil,
            loadCredentials: { creds },
            transport: { _ in sendEmptyHits.update { $0 += 1 }; return (okSmsJson, 200) },
            defaults: defaults
        )
        expect(sendEmptyFwd.ok && sendEmptyHits.get() == 1, "sendMessage(valid text, [empty]) forwards text once")

        let sendMixedHits = LockedBox(0)
        let sendMixed = ImcodesSmsForwarder.resolveAttachmentInputs(
            [
                makeInput("doc.pdf", mimeType: "application/pdf", outcome: .data(validBytes)),
                makeInput("empty.txt", outcome: .empty),
                makeInput("empty-mem.bin", mimeType: nil, outcome: .data(Data())),
            ],
            for: .forwardEvent(title: "Notice", body: "With PDF")
        )
        expect(sendMixed.error == nil && sendMixed.payloads.count == 1 && sendMixed.payloads[0].filename == "doc.pdf", "forwardEvent(valid body, mixed) keeps only valid attachment")
        let sendMixedFwd = await ImcodesSmsForwarder.forward(
            sender: "10086",
            body: "With PDF",
            attachments: sendMixed.payloads,
            deviceName: nil,
            loadCredentials: { creds },
            transport: { _ in sendMixedHits.update { $0 += 1 }; return (okSmsAttJson, 200) },
            defaults: defaults
        )
        expect(sendMixedFwd.ok && sendMixedHits.get() == 1, "forwardEvent(valid body, mixed) forwards valid attachment once")

        // 20c. Blank text with [empty] rejects attachmentEmpty with 0 HTTP calls.
        let blankEventResolved = ImcodesSmsForwarder.resolveAttachmentInputs(
            [makeInput("empty.txt", outcome: .empty)],
            for: .forwardEvent(title: "  ", body: "   \n ")
        )
        expect(blankEventResolved.error?.outcome == .attachmentEmpty, "forwardEvent(blank title & body, [empty]) rejects attachmentEmpty")

        // 20d. Within 20 raw items: 15 empty + 5 valid succeeds; 14 empty + 6 valid rejects tooManyAttachments.
        let twentyMixedOk = (0..<15).map { makeInput("e\($0).txt", outcome: .empty) }
            + (0..<5).map { makeInput("v\($0).txt", outcome: .data(validBytes)) }
        let twentyMixedOkRes = ImcodesSmsForwarder.resolveAttachmentInputs(twentyMixedOk, for: .sendMessage(message: "ok"))
        expect(twentyMixedOkRes.error == nil && twentyMixedOkRes.payloads.count == 5, "20 raw items (15 empty + 5 valid) accepted")

        let twentySixValid = (0..<14).map { makeInput("e\($0).txt", outcome: .empty) }
            + (0..<6).map { makeInput("v\($0).txt", outcome: .data(validBytes)) }
        let twentySixValidRes = ImcodesSmsForwarder.resolveAttachmentInputs(twentySixValid, for: .sendMessage(message: "ok"))
        expect(twentySixValidRes.error?.outcome == .tooManyAttachments, "20 raw items (14 empty + 6 valid) rejects tooManyAttachments")

        // 20e. >20 raw items MUST reject tooManyAttachments with ZERO load calls (no silent truncation).
        let loadCalls21Valid = LockedBox(0)
        let trailingValid21 = (0..<20).map { makeInput("e\($0).txt", outcome: .empty, counter: loadCalls21Valid) }
            + [makeInput("trailing.pdf", mimeType: "application/pdf", outcome: .data(validBytes), counter: loadCalls21Valid)]
        let res21Valid = ImcodesSmsForwarder.resolveAttachmentInputs(trailingValid21, for: .sendMessage(message: "hello"))
        expect(res21Valid.error?.outcome == .tooManyAttachments && loadCalls21Valid.get() == 0, "21 items (20 empty + trailing valid) rejects tooManyAttachments with 0 loads")

        let loadCalls21Sixth = LockedBox(0)
        let trailingSixth21 = (0..<5).map { makeInput("v\($0).txt", outcome: .data(validBytes), counter: loadCalls21Sixth) }
            + (0..<15).map { makeInput("e\($0).txt", outcome: .empty, counter: loadCalls21Sixth) }
            + [makeInput("sixth.txt", outcome: .data(validBytes), counter: loadCalls21Sixth)]
        let res21Sixth = ImcodesSmsForwarder.resolveAttachmentInputs(trailingSixth21, for: .forwardEvent(title: "evt", body: "hello"))
        expect(res21Sixth.error?.outcome == .tooManyAttachments && loadCalls21Sixth.get() == 0, "21 items (5 valid + 15 empty + 6th valid) rejects tooManyAttachments with 0 loads")

        let loadCallsNoText6 = LockedBox(0)
        let noText6 = (0..<6).map { makeInput("x\($0).txt", outcome: .empty, counter: loadCallsNoText6) }
        let resNoText6 = ImcodesSmsForwarder.resolveAttachmentInputs(noText6, for: .forwardEvent(title: "  ", body: nil))
        expect(resNoText6.error?.outcome == .tooManyAttachments && loadCallsNoText6.get() == 0, "6 items with blank title & nil body short-circuits with 0 loads")

        // 20f. Size limit & I/O read failure remain strictly enforced when ignoring empty placeholders.
        let tooLargeRes = ImcodesSmsForwarder.resolveAttachmentInputs(
            [makeInput("big.bin", mimeType: "application/octet-stream", outcome: .tooLarge)],
            for: .sendMessage(message: "hello")
        )
        expect(tooLargeRes.error?.outcome == .attachmentTooLarge, "hasText=true with oversized file rejects attachmentTooLarge")

        let unreadableRes = ImcodesSmsForwarder.resolveAttachmentInputs(
            [makeInput("bad.pdf", mimeType: "application/pdf", outcome: .readFailed)],
            for: .forwardEvent(title: "evt", body: "hello")
        )
        expect(unreadableRes.error?.outcome == .attachmentReadFailed, "hasText=true with unreadable file rejects attachmentReadFailed")

        // 20g. Policy check for SendMedia(prompt: "hi") must NEVER ignore empty files.
        expect(!ImcodesSmsForwarder.shouldIgnoreEmptyAttachments(for: .sendMedia(prompt: "hi")), "sendMedia with prompt never ignores empty files")
        let mediaRes = ImcodesSmsForwarder.resolveAttachmentInputs(
            [makeInput("empty.jpg", mimeType: "image/jpeg", outcome: .empty)],
            for: .sendMedia(prompt: "hi")
        )
        expect(mediaRes.error?.outcome == .attachmentEmpty, "sendMedia([empty], prompt: 'hi') rejects attachmentEmpty")

        let passedCount = passed.get()
        let failureCount = failures.get()
        print("ForwardSmsAppIntentTests: \(passedCount) passed, \(failureCount) failed")
        if failureCount > 0 { exit(1) }
    }
}
