import Security
import XCTest
@testable import Edith

final class GatewayClientTests: XCTestCase {
    func testGatewayOriginValidation() throws {
        XCTAssertEqual(try GatewayClient.baseURL(""), GatewayClient.defaultBaseURL)
        XCTAssertEqual(try GatewayClient.baseURL("https://HOST.example/").absoluteString, "https://host.example")
        XCTAssertEqual(try GatewayClient.baseURL("http://127.0.0.1:8080").port, 8080)
        for url in ["http://gateway.example", "https://user@host.example", "file:///abc",
                    "https://host.example/path", "https://host.example?foo", "https://host.example#bar"] {
            XCTAssertThrowsError(try GatewayClient.baseURL(url))
        }
    }

    func testNativeChoicesPreserveServerLabelsAndExactBindings() throws {
        let item = try decode(InboxFixture.question)
        XCTAssertTrue(item.canDecide)
        XCTAssertTrue(item.operationText.contains("nested"))
        XCTAssertEqual(item.interactiveOptions.map(\.label), ["Use suggested values", "Stop"])
        XCTAssertEqual(item.interactiveOptions.first?.description, "Only this run")
        let body = try item.decisionBody(choice: "approve", optionID: "once:1", steeringNote: nil)
        XCTAssertEqual(body, ["choice": "approve", "optionId": "once:1", "operationDigest": InboxFixture.digest])
        XCTAssertThrowsError(try item.decisionBody(choice: "deny", optionID: "once:1", steeringNote: nil))
        XCTAssertThrowsError(try item.decisionBody(choice: "approve", optionID: "readonly", steeringNote: nil))
        XCTAssertThrowsError(try item.decisionBody(choice: "approve", optionID: nil, steeringNote: nil))
        XCTAssertThrowsError(try item.decisionBody(choice: "approve", optionID: "custom", steeringNote: " "))
        let reply = try item.decisionBody(choice: "approve", optionID: "custom", steeringNote: "Only the docs")
        XCTAssertEqual(reply["steeringNote"], "Only the docs")
        XCTAssertEqual(reply["optionId"], "custom")
    }

    func testUnavailableAndReportedItemsAreReadOnly() throws {
        for (key, value) in [
            ("canDecide", false as Any), ("scopeRedacted", true), ("status", "acknowledged"),
            ("operation", ["tool": "empty"]), ("operationDigest", "bad"),
            ("expiresAt", "2000-01-01T00:00:00.000Z"), ("source", "reported")
        ] {
            var json = InboxFixture.question
            json[key] = value
            let item = try decode(json)
            XCTAssertFalse(item.canDecide)
            XCTAssertThrowsError(try item.decisionBody(choice: "approve", optionID: "once:1", steeringNote: nil))
        }
        var report = InboxFixture.question
        report["source"] = "reported"
        report["operation"] = [:] as [String: String]
        report["operationDigest"] = NSNull()
        report["nativeOptions"] = nil
        let item = try decode(report)
        XCTAssertFalse(item.canDecide)
        XCTAssertTrue(item.nativeOptions.isEmpty)
    }

    func testAttentionDisplayFormattingAndLegacyExpiry() throws {
        var json = InboxFixture.question
        json["title"] = "Run a command"
        json["kind"] = "permission"
        json["product"] = "codex"
        json["operation"] = ["tool": "Bash", "command": "bun test\n  --watch", "cwd": "/work/engram"]
        json["expiresAt"] = NSNull()
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]

        json["createdAt"] = formatter.string(from: Date().addingTimeInterval(-86_400 - 120))
        let stale = try decode(json)
        XCTAssertTrue(stale.isCommandHeadline)
        XCTAssertEqual(stale.displayHeadline, "bun test --watch")
        XCTAssertEqual(stale.productDisplayName, "Codex")
        XCTAssertTrue(stale.isExpired)

        json["createdAt"] = formatter.string(from: Date().addingTimeInterval(-305))
        let fresh = try decode(json)
        XCTAssertFalse(fresh.isExpired)
        XCTAssertEqual(fresh.relativeAgeText(), "5m ago")
        XCTAssertTrue(fresh.metadataLine.contains("Codex"))
        XCTAssertTrue(fresh.metadataLine.contains("5m ago"))
    }

    func testBrandCatalogResolvesVendoredAgentMarks() {
        XCTAssertEqual(BrandCatalog.resolve("Claude Code"), .init(assetName: "brand-claude", isMono: false))
        XCTAssertEqual(BrandCatalog.resolve("Antigravity"), .init(assetName: "brand-antigravity", isMono: false))
        XCTAssertEqual(BrandCatalog.resolve("codex"), .init(assetName: "brand-codex", isMono: false))
        XCTAssertEqual(BrandCatalog.resolve("Cursor"), .init(assetName: "brand-cursor", isMono: true))
        XCTAssertEqual(BrandCatalog.resolve("Gemini CLI"), .init(assetName: "brand-gemini", isMono: false))
        XCTAssertEqual(BrandCatalog.resolve("T3 Code"), .init(assetName: "brand-t3", isMono: true, systemImage: "rectangle.split.2x1"))
        XCTAssertEqual(BrandCatalog.resolve("t3-code"), .init(assetName: "brand-t3", isMono: true, systemImage: "rectangle.split.2x1"))
        XCTAssertEqual(BrandCatalog.resolve("t3"), .init(assetName: "brand-t3", isMono: true, systemImage: "rectangle.split.2x1"))
        XCTAssertNil(BrandCatalog.resolve("gpt3"))
        XCTAssertNil(BrandCatalog.resolve("unknown-agent-xyz"))
    }

    func testFriendlyUserCopyScrubsTransportJargon() {
        let timedOut = friendlyUserCopy(gatewayProblem(URLError(.timedOut)))
        XCTAssertFalse(timedOut.localizedCaseInsensitiveContains("gateway"))
        XCTAssertFalse(timedOut.localizedCaseInsensitiveContains("relay"))
        XCTAssertEqual(timedOut, "Edith is taking longer than usual.")

        let relayErr = friendlyUserCopy("Relay unavailable on gateway")
        XCTAssertFalse(relayErr.localizedCaseInsensitiveContains("gateway"))
        XCTAssertFalse(relayErr.localizedCaseInsensitiveContains("relay"))
    }

    func testGenericReportedHeadlinesMetadataAndEdithCopyNormalization() throws {
        let now = Date(timeIntervalSince1970: 1_760_000_000)
        let formatter = ISO8601DateFormatter()
        let twentyOneHoursAgo = formatter.string(from: now.addingTimeInterval(-21 * 3600))

        for (title, kind, expectedLabel) in [
            ("Work is blocked", "blocked", "Blocked"),
            ("An agent has a question", "question", "Question"),
            ("An agent reported a failure", "failed", "Failed")
        ] {
            var json = InboxFixture.question
            json["id"] = "erp_0123456789abcdef0123456789abcdef_fedcba9876543210fedcba9876543210_b_0"
            json["source"] = "reported"
            json["title"] = title
            json["kind"] = kind
            json["product"] = "claude-code"
            json["project"] = "inference"
            json["taskId"] = "task_0123456789abcdef0123456789abcdef"
            json["summary"] = "Waiting on CI credentials for deploy"
            json["reason"] = "Retry after secret rotation."
            json["canDecide"] = false
            json["operation"] = [:] as [String: String]
            json["operationDigest"] = NSNull()
            json["nativeOptions"] = nil
            json["createdAt"] = twentyOneHoursAgo
            json["decisionUnavailableReason"] = "This is an agent report. Engram has no verified response channel for it."

            let item = try decode(json)
            XCTAssertTrue(item.isGenericReportedTitle)
            XCTAssertEqual(item.displayHeadline, "Waiting on CI credentials for deploy")
            XCTAssertEqual(item.kindBadgeLabel, expectedLabel)
            XCTAssertEqual(item.rowMetadataSegments(relativeTo: now), ["Claude Code", "inference", "21h ago"])
            XCTAssertEqual(item.detailMetadataSegments(relativeTo: now), ["Agent report", "Claude Code", "inference", "21h ago"])
            XCTAssertEqual(item.displayUnavailableReason, "This is an agent report. Edith has no verified response channel for it.")
            XCTAssertFalse(item.displayUnavailableReason.contains("Engram"))
            XCTAssertEqual(item.reportCopyText, "Waiting on CI credentials for deploy\n\nRetry after secret rotation.")
            XCTAssertEqual(
                item.webTaskURL(baseURL: URL(string: "https://engram.ani.computer")!)?.absoluteString,
                "https://engram.ani.computer/app#jobs?job=task_0123456789abcdef0123456789abcdef"
            )
        }

        XCTAssertEqual(gatewayProblem(URLError(.timedOut)), "The gateway is taking longer than usual.")
    }

    func testGatewaySessionOptionalEmailDecoding() throws {
        let legacyData = Data(#"{"token":"ens_legacy","workspaceID":7,"workspaceName":"Ani HQ"}"#.utf8)
        let legacy = try JSONDecoder().decode(GatewaySession.self, from: legacyData)
        XCTAssertNil(legacy.email)
        XCTAssertEqual(legacy.workspaceID, 7)
        XCTAssertEqual(legacy.workspaceName, "Ani HQ")

        let modernData = Data(#"{"token":"ens_modern","email":"ani@example.invalid","workspaceID":7,"workspaceName":"Ani HQ"}"#.utf8)
        let modern = try JSONDecoder().decode(GatewaySession.self, from: modernData)
        XCTAssertEqual(modern.email, "ani@example.invalid")
    }

    func testRemoteDeviceOptionalMetadataDecoding() throws {
        let now = Date(timeIntervalSince1970: 1_760_000_000)
        let formatter = ISO8601DateFormatter()
        let fiveMinutesAgo = formatter.string(from: now.addingTimeInterval(-300))

        let minimalData = Data(#"{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","label":"iPhone","kind":"ios","hostId":"Mac Studio"}"#.utf8)
        let minimal = try JSONDecoder().decode(RemoteDevice.self, from: minimalData)
        XCTAssertNil(minimal.displayProfile)
        XCTAssertNil(minimal.capsMask)
        XCTAssertNil(minimal.connected)
        XCTAssertNil(minimal.capabilitySummary)
        XCTAssertEqual(minimal.metadataSegments(includeShortID: true, relativeTo: now), ["Mac Studio", "#aaaaaa"])

        let liveJSON: [String: Any] = [
            "id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "label": "iPhone",
            "kind": "ios",
            "displayProfile": "RichMobile",
            "sigAlg": "EcdsaP256",
            "hostId": "Mac Studio",
            "capsMask": 31,
            "connected": true,
            "lastSeenAt": fiveMinutesAgo
        ]
        let live = try JSONDecoder().decode(RemoteDevice.self, from: JSONSerialization.data(withJSONObject: liveJSON))
        XCTAssertEqual(live.capabilitySummary, "Live control")
        XCTAssertEqual(live.relativeStatusText(relativeTo: now), "Connected")

        let approveJSON: [String: Any] = [
            "id": "cccccccccccccccccccccccccccccccc",
            "label": "iPhone",
            "kind": "ios",
            "hostId": "Mac Studio",
            "capsMask": 3,
            "lastSeenAt": fiveMinutesAgo
        ]
        let approve = try JSONDecoder().decode(RemoteDevice.self, from: JSONSerialization.data(withJSONObject: approveJSON))
        XCTAssertEqual(approve.capabilitySummary, "View & approve")
        XCTAssertEqual(approve.relativeStatusText(relativeTo: now), "Seen 5m ago")

        let viewOnlyJSON: [String: Any] = [
            "id": "dddddddddddddddddddddddddddddddd",
            "label": "iPhone",
            "kind": "ios",
            "hostId": "Mac Studio",
            "capsMask": 1,
            "createdAt": fiveMinutesAgo
        ]
        let viewOnly = try JSONDecoder().decode(RemoteDevice.self, from: JSONSerialization.data(withJSONObject: viewOnlyJSON))
        XCTAssertEqual(viewOnly.capabilitySummary, "View only")
        XCTAssertEqual(viewOnly.relativeStatusText(relativeTo: now), "Added 5m ago")
    }

    private func decode(_ fields: [String: Any]) throws -> AttentionRequest {
        try JSONDecoder().decode(AttentionRequest.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    func testSignInAndPairingCodeParsing() {
        XCTAssertEqual(GatewayClient.normalizeSignInCode("4829"), "4829")
        XCTAssertEqual(GatewayClient.normalizeSignInCode("48 29"), "4829")
        XCTAssertEqual(GatewayClient.normalizeSignInCode("48-29"), "4829")
        XCTAssertNil(GatewayClient.normalizeSignInCode("123"))
        XCTAssertNil(GatewayClient.normalizeSignInCode("12345"))
        XCTAssertNil(GatewayClient.normalizeSignInCode("12ab"))

        XCTAssertEqual(GatewayClient.parsePairingCode("ABC-123-XYZ"), "ABC-123-XYZ")
        XCTAssertEqual(GatewayClient.parsePairingCode("edith://pair?code=ABC-123-XYZ"), "ABC-123-XYZ")
        XCTAssertEqual(GatewayClient.parsePairingCode("https://engram.ani.computer/app?code=XYZ-789"), "XYZ-789")
        XCTAssertNil(GatewayClient.parsePairingCode("https://example.com/no-code"))
        XCTAssertNil(GatewayClient.parsePairingCode("   "))
    }

    @MainActor
    func testEmailCodeSignInPersistsSession() async throws {
        let service = "computer.ani.edith.ios.tests." + UUID().uuidString
        defer {
            SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service] as CFDictionary)
        }
        let store = KeychainStore(service: service)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [GatewayFixture.self]
        let baseURL = try GatewayClient.baseURL("https://example.invalid")
        let gateway = try GatewayClient(baseURL: baseURL, store: store, configuration: config)
        do {
            try await gateway.signIn(email: "member@example.invalid", code: "123")
            XCTFail("Short code must be rejected before hitting the network")
        } catch GatewayError.invalidSignInCode {}
        try await gateway.requestSignInLink(email: "member@example.invalid")
        try await gateway.signIn(email: "member@example.invalid", code: "48 29")
        XCTAssertEqual(gateway.workspaceID, 42)
        XCTAssertEqual(try store.session(for: baseURL)?.email, "member@example.invalid")
    }

    @MainActor
    func testOneStepQRClaimAndExchangeSignsInAndPairs() async throws {
        let service = "computer.ani.edith.ios.tests." + UUID().uuidString
        defer {
            SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service] as CFDictionary)
        }
        GatewayFixture.exchangeAttempts = 0
        let store = KeychainStore(service: service)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [GatewayFixture.self]
        let baseURL = try GatewayClient.baseURL("https://example.invalid")
        let gateway = try GatewayClient(baseURL: baseURL, store: store, configuration: config)
        let claim = try await gateway.claimPairing(code: "one-step-code")
        XCTAssertNil(gateway.workspaceID)
        XCTAssertTrue(try gateway.bindings().isEmpty)
        let first = try await gateway.exchangePairingSession(claim)
        XCTAssertFalse(first)
        XCTAssertNil(gateway.workspaceID)
        XCTAssertTrue(try gateway.bindings().isEmpty)
        let second = try await gateway.exchangePairingSession(claim)
        XCTAssertTrue(second)
        XCTAssertEqual(gateway.workspaceID, 42)
        XCTAssertEqual(try gateway.bindings(), [claim.binding])
        XCTAssertEqual(try store.session(for: baseURL)?.email, "member@example.invalid")
    }

    @MainActor
    func testAccountPinningPairingAttentionAndRevocation() async throws {
        let service = "computer.ani.edith.ios.tests." + UUID().uuidString
        defer {
            SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service] as CFDictionary)
        }
        let store = KeychainStore(service: service)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [GatewayFixture.self]
        let baseURL = try GatewayClient.baseURL("https://example.invalid")
        let gateway = try GatewayClient(baseURL: baseURL, store: store, configuration: config)
        let login = "/app#join=inv_" + String(repeating: "a", count: 32)
        do {
            try await gateway.signIn(token: "https://different.invalid" + login)
            XCTFail("A link for a different gateway must be rejected")
        } catch GatewayError.invalidLink {}
        try await gateway.signIn(token: baseURL.absoluteString + login)
        XCTAssertEqual(gateway.workspaceID, 42)
        let host = try await gateway.pair(code: "example")
        XCTAssertEqual(host.deviceBytes.count, 16)
        XCTAssertEqual(host.hostX25519.count, 32)
        XCTAssertEqual(host.relayURL?.scheme, "wss")

        // A fresh client restores only its own session and keychain bindings.
        let restored = try GatewayClient(baseURL: baseURL, store: store, configuration: config)
        XCTAssertTrue(try restored.bindings() == [host])
        let signer = try store.signingKey(for: host)
        let controller = try store.agreementKey(for: host)
        XCTAssertEqual(signer.publicKey.x963Representation.count, 65)
        XCTAssertEqual(controller.publicKey.rawRepresentation.count, 32)
        XCTAssertThrowsError(try store.saveIdentity(signing: signer, agreement: controller, for: host))
        XCTAssertNil(try GatewayClient(store: store).workspaceID)
        let other = GatewaySession(token: "", email: "member@example.invalid", workspaceID: 43, workspaceName: "Other")
        XCTAssertTrue(try store.bindings(for: baseURL, session: other).isEmpty)
        let token = try await restored.relayToken(for: host)
        XCTAssertFalse(token.isEmpty)
        let inbox = try await restored.attention()
        XCTAssertFalse(inbox.moreRequests)
        XCTAssertFalse(inbox.moreReported)
        let item = try XCTUnwrap(inbox.requests.first)
        let result = try await restored.resolve(item, choice: "approve", optionID: "once:1")
        XCTAssertEqual(result.status, "decision_queued")
        let apnsConfigured = try await restored.registerAPNsDevice(
            token: String(repeating: "ab", count: 32),
            environment: "sandbox"
        )
        XCTAssertTrue(apnsConfigured)
        let sentCount = try await restored.sendTestPush()
        XCTAssertEqual(sentCount, 1)
        let revoked = try await restored.revoke(deviceID: host.deviceID)
        XCTAssertTrue(revoked.hostRevocationPending)
        XCTAssertTrue(try restored.bindings().isEmpty)
        XCTAssertThrowsError(try store.agreementKey(for: host))
        XCTAssertThrowsError(try store.signingKey(for: host))
        let pairedAgain = try await restored.pair(code: "second example")
        let nextKey = try store.agreementKey(for: pairedAgain)
        XCTAssertTrue(nextKey.publicKey.rawRepresentation != controller.publicKey.rawRepresentation)
        try restored.signOut()
        XCTAssertTrue(try store.session(for: baseURL) == nil)
    }

    @MainActor func testLiveCapsUpdatePersistsWithoutBreakingRelayTokens() async throws {
        let service = "computer.ani.edith.ios.tests." + UUID().uuidString
        defer {
            SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service] as CFDictionary)
        }
        let store = KeychainStore(service: service)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [GatewayFixture.self]
        let baseURL = try GatewayClient.baseURL("https://example.invalid")
        let gateway = try GatewayClient(baseURL: baseURL, store: store, configuration: config)
        try await gateway.signIn(token: baseURL.absoluteString + "/app#join=inv_" + String(repeating: "a", count: 32))
        let host = try await gateway.pair(code: "caps example")
        XCTAssertEqual(host.capsMask, 7)

        let upgraded = try XCTUnwrap(try gateway.updateCaps(31, for: host))
        XCTAssertEqual(upgraded.capsMask, 31)
        XCTAssertEqual(try gateway.bindings().map(\.capsMask), [31])
        XCTAssertNil(try gateway.updateCaps(31, for: host), "unchanged")
        XCTAssertNil(try gateway.updateCaps(63, for: host), "ADMIN is never stored")
        XCTAssertNil(try gateway.updateCaps(30, for: host), "VIEW is required")
        // The connection worker still holds the original (caps 7) binding.
        let stale = try await gateway.relayToken(for: host)
        XCTAssertFalse(stale.isEmpty)
        let fresh = try await gateway.relayToken(for: upgraded)
        XCTAssertFalse(fresh.isEmpty)
        let restored = try GatewayClient(baseURL: baseURL, store: store, configuration: config)
        XCTAssertEqual(try restored.bindings().first?.capsMask, 31, "persisted in the Keychain")
        try gateway.signOut()
    }
}

enum InboxFixture {
    static let id = "ear_" + String(repeating: "b", count: 32)
    static let digest = String(repeating: "a", count: 64)
    static var question: [String: Any] {
        [
            "id": id, "title": "Choose values", "summary": "Review options", "source": "native",
            "kind": "question", "product": "codex", "status": "pending", "canDecide": true,
            "scopeRedacted": false, "operationDigest": digest, "expiresAt": "2099-07-01T00:00:00.123Z",
            "operation": ["tool": "example", "arguments": ["nested": [1, 2, 3]]],
            "nativeOptions": [
                ["id": "once:1", "label": "Use suggested values", "description": "Only this run",
                 "tone": "primary", "decision": "approve", "interactive": true],
                ["id": "readonly", "label": "Open locally", "decision": "approve", "interactive": false],
                ["id": "stop", "label": "Stop", "tone": "danger", "decision": "deny", "interactive": true]
            ]
        ]
    }
}

/// Entirely local. Return an error for any unrecognized path or authorization.
final class GatewayFixture: URLProtocol {
    static var exchangeAttempts = 0
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let url = request.url!
        let path = url.path()
        let cookie = "engram_session=ens_" + String(repeating: "b", count: 32)
        let device = String(repeating: "c", count: 32)
        let key = String(repeating: "d", count: 64)
        let offer = String(repeating: "e", count: 32)
        let signIn = path == "/api/invites/accept" || path == "/api/login/email" || path == "/api/login/code" ||
            path == "/api/remote/pairing/claim" || path == "/api/remote/pairing/exchange"
        let authorized = request.value(forHTTPHeaderField: "Cookie") == cookie &&
            request.value(forHTTPHeaderField: "X-Engram-Workspace") == "42"
        guard url.host == "example.invalid", request.value(forHTTPHeaderField: "X-Engram-Console") == "1",
              signIn || authorized else {
            client?.urlProtocol(self, didFailWithError: URLError(.userAuthenticationRequired))
            return
        }
        var status = 200
        var headers = ["Content-Type": "application/json"]
        let json: [String: Any]
        switch (request.httpMethod, path) {
        case ("POST", "/api/remote/pairing/claim"):
            status = 201
            json = ["offerId": offer, "claimSecret": "claim-secret-test",
                    "device": ["id": device, "label": "iPhone", "hostId": "Test Mac", "kind": "ios",
                               "sigAlg": "EcdsaP256", "displayProfile": "RichMobile", "capsMask": 7],
                    "hostEd25519PubHex": key, "hostX25519PubHex": key, "relayUrl": "wss://relay.invalid/ws"]
        case ("POST", "/api/remote/pairing/exchange"):
            Self.exchangeAttempts += 1
            if Self.exchangeAttempts == 1 {
                status = 202
                json = ["status": "awaiting_confirmation"]
            } else {
                headers["Set-Cookie"] = cookie + "; HttpOnly; Secure; Path=/; SameSite=Strict"
                json = ["status": "confirmed", "email": "member@example.invalid", "role": "member",
                        "org": ["id": 42, "name": "Test"]]
            }
        case ("POST", "/api/login/email"):
            json = ["sent": true]
        case ("POST", "/api/login/code"):
            guard let body = request.httpBody ?? request.httpBodyStream.map({ stream in
                stream.open(); defer { stream.close() }
                var data = Data(); var buffer = [UInt8](repeating: 0, count: 1024)
                while stream.hasBytesAvailable {
                    let count = stream.read(&buffer, maxLength: buffer.count)
                    if count > 0 { data.append(buffer, count: count) } else { break }
                }
                return data
            }),
                  let parsed = try? JSONSerialization.jsonObject(with: body) as? [String: String],
                  parsed["email"] == "member@example.invalid",
                  parsed["code"] == "4829" else {
                client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
                return
            }
            headers["Set-Cookie"] = cookie + "; HttpOnly; Secure; Path=/; SameSite=Strict"
            json = ["email": "member@example.invalid", "role": "member", "org": ["id": 42, "name": "Test"]]
        case ("POST", "/api/invites/accept"):
            headers["Set-Cookie"] = cookie + "; HttpOnly; Secure; Path=/; SameSite=Strict"
            json = ["email": "member@example.invalid", "role": "member", "org": ["id": 42, "name": "Test"]]
        case ("POST", "/api/remote/pairing/complete"):
            status = 201
            json = ["device": ["id": device, "label": "Test", "hostId": "Test Mac", "kind": "ios",
                               "sigAlg": "EcdsaP256", "displayProfile": "RichMobile", "capsMask": 7],
                    "hostEd25519PubHex": key, "hostX25519PubHex": key, "relayUrl": "wss://relay.invalid/ws"]
        case ("POST", "/api/remote/relay-token"):
            json = ["token": "local-test"]
        case ("GET", "/api/execution-attention"):
            status = 404
            json = [:]
        case ("GET", "/api/attention"):
            json = ["requests": [InboxFixture.question]]
        case ("POST", "/api/attention/\(InboxFixture.id)/decision"):
            var item = InboxFixture.question
            item["status"] = "decision_queued"
            item["decision"] = "approve"
            item["decisionOptionId"] = "once:1"
            json = ["request": item]
        case ("POST", "/api/attention/push/apns"):
            status = 201
            json = ["configured": true, "device": ["id": "ead_" + String(repeating: "1", count: 32), "environment": "sandbox"]]
        case ("POST", "/api/attention/push/test"):
            json = ["sent": 1, "removed": 0, "failed": 0]
        case ("GET", "/api/remote/devices"):
            json = ["devices": [
                ["id": device, "label": "Ani’s iPhone", "kind": "ios", "displayProfile": "RichMobile",
                 "sigAlg": "EcdsaP256", "hostId": "Mac Studio", "capsMask": 31],
                ["id": String(repeating: "f", count: 32), "label": "Old iPad", "kind": "ios",
                 "displayProfile": "RichMobile", "sigAlg": "EcdsaP256", "hostId": "MacBook Pro",
                 "capsMask": 7, "revokedAt": "2026-12-20T12:00:00Z"]
            ]]
        case ("DELETE", "/api/remote/devices/\(device)"):
            json = ["ok": true, "relayRevoked": true, "hostRevocationPending": true, "revocationScope": "account_and_relay"]
        default:
            client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
            return
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: json))
        client?.urlProtocolDidFinishLoading(self)
    }
}
