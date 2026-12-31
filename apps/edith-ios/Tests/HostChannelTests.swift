import XCTest
@testable import Edith

@MainActor
final class HostChannelTests: XCTestCase {
    private let repoID = "0123456789abcdef"

    private func catalogJSON(_ extra: String = "") -> String {
        """
        {"v":1,"host":"Studio\\u202e","caps":31,"features":["terminal_ext_v1"],"limits":{"maxRemoteSessions":8},
         "agents":[{"id":"claude","label":"Claude Code","installed":true,"wrapped":true},
                   {"id":"codex","label":"Codex","installed":false,"wrapped":false},
                   {"id":"Bad ID","label":"x","installed":true},
                   {"id":"claude","label":"dup","installed":true}],
         "repos":[{"id":"\(repoID)","name":"engram","path":"/Users/ani/repos/os/engram","lastActiveMs":1766570000000},
                  {"id":"nothex","name":"bad","path":"/Users/ani/bad"},
                  {"id":"fedcba9876543210","name":"rel","path":"relative/path"}],
         "future":{"ignored":true}\(extra)}
        """
    }

    private func hostEnvelope(_ text: String, seq: UInt64 = 1) -> SessionEnvelope {
        SessionEnvelope(id: HostEvents.sessionID, epoch: 1, sequence: seq, body: ["Event": ["Output": ["Text": text]]])
    }

    private func spawnResult(_ command: String, ok: Bool, session: String? = nil, error: String? = nil) -> SpawnResult {
        var object: [String: Any] = ["commandId": command, "ok": ok]
        if let session { object["sessionId"] = session }
        if let error { object["error"] = error }
        return SpawnResult.decode(try! JSONSerialization.data(withJSONObject: object))!
    }

    // MARK: Routing

    func testHostChannelIsRoutedBeforeSessionCreation() throws {
        let host = hostEnvelope(HostEvents.catalogPrefix + catalogJSON())
        XCTAssertEqual(EdithRelaySession.route(host), .host)
        XCTAssertEqual(EdithRelaySession.route(SessionEnvelope(id: HostEvents.sessionID, epoch: 1, sequence: 2,
                                                               body: ["Ack": ["seq": "1"]])), .host)
        XCTAssertEqual(EdithRelaySession.route(SessionEnvelope(id: "s", epoch: 1, sequence: 1,
                                                               body: ["Event": ["Status": [:]]])), .session)
        XCTAssertEqual(EdithRelaySession.route(SessionEnvelope(id: "s", epoch: 1, sequence: 1,
                                                               body: ["Terminal": ["Style": [:]]])), .session)
        XCTAssertEqual(EdithRelaySession.route(SessionEnvelope(id: "hub-live", epoch: 1, sequence: 1, body: "Pong")), .ignore)

        let relay = EdithRelaySession()
        relay.installForTesting(binding: CapabilityTests.binding(caps: 31))
        relay.ingestHostForTesting(host)
        relay.ingestHostForTesting(hostEnvelope("plain text on host channel", seq: 2))
        relay.ingestHostForTesting(hostEnvelope(HostEvents.spawnResultPrefix + "{broken", seq: 3))
        XCTAssertTrue(relay.sessions.isEmpty, "no phantom edith-host card")
        XCTAssertEqual(relay.hostCatalog?.installedAgents.map(\.id), ["claude"])

        // Styling for an unknown session never creates a card either.
        try relay.ingestSessionForTesting(SessionEnvelope(id: "ghost", epoch: 1, sequence: 1, body: ["Terminal": [
            "Style": ["rev": "1", "part": 0, "total": 1, "rows": []]
        ]]))
        XCTAssertTrue(relay.sessions.isEmpty)
    }

    func testSpawnResultsAreForwarded() {
        let relay = EdithRelaySession()
        relay.installForTesting(binding: CapabilityTests.binding(caps: 31))
        var results: [SpawnResult] = []
        relay.onSpawnResult = { results.append($0) }
        let command = String(repeating: "ab", count: 16)
        relay.ingestHostForTesting(hostEnvelope(HostEvents.spawnResultPrefix
            + "{\"commandId\":\"\(command)\",\"ok\":true,\"sessionId\":\"\(String(repeating: "c", count: 32))\"}"))
        XCTAssertEqual(results.first?.commandID, command)
        XCTAssertEqual(results.first?.sessionID, String(repeating: "c", count: 32))
        XCTAssertTrue(relay.sessions.isEmpty)
    }

    // MARK: Catalog and results

    func testHostCatalogDecodingIsStrictAboutIdentityAndLenientAboutExtras() throws {
        let catalog = try XCTUnwrap(HostCatalog.decode(Data(catalogJSON().utf8)))
        XCTAssertEqual(catalog.host, "Studio\u{FFFD}")
        XCTAssertEqual(catalog.caps, 31)
        XCTAssertEqual(catalog.maxRemoteSessions, 8)
        XCTAssertEqual(catalog.features, ["terminal_ext_v1"])
        XCTAssertEqual(catalog.agents.map(\.id), ["claude", "codex"])
        XCTAssertEqual(catalog.installedAgents.map(\.label), ["Claude Code"])
        XCTAssertTrue(catalog.agents[0].wrapped)
        XCTAssertEqual(catalog.repos.map(\.id), [repoID])
        XCTAssertEqual(catalog.repos.first?.lastActiveMs, 1_766_570_000_000)
        XCTAssertEqual(catalog.inferredHome, "/Users/ani")

        XCTAssertNil(HostCatalog.decode(Data(catalogJSON().replacingOccurrences(of: "\"v\":1", with: "\"v\":2").utf8)))
        XCTAssertNil(HostCatalog.decode(Data(catalogJSON().replacingOccurrences(of: "\"v\":1", with: "\"v\":true").utf8)))
        XCTAssertNil(HostCatalog.decode(Data("not json".utf8)))
        XCTAssertEqual(HostEvents.parse(["Event": ["Output": ["Text": HostEvents.catalogPrefix + "{\"v\":3}"]]]), .ignored)
    }

    func testHostCatalogDecodesCloudHostMetadataAndFormatsUptime() throws {
        // Older host omits all optional metadata fields cleanly.
        let legacy = try XCTUnwrap(HostCatalog.decode(Data(catalogJSON().utf8)))
        XCTAssertNil(legacy.hostKind)
        XCTAssertNil(legacy.hostKindLabel)
        XCTAssertNil(legacy.hostOs)
        XCTAssertNil(legacy.hostArch)
        XCTAssertNil(legacy.uptimeSec)
        XCTAssertNil(legacy.formattedUptime)
        XCTAssertNil(legacy.metadataCaption)

        // Mac, Linux, and Cloud kinds decode with exact allowlist + zero-jargon captions.
        let cloud = try XCTUnwrap(HostCatalog.decode(Data(catalogJSON(
            ",\"hostKind\":\"cloud\",\"hostOs\":\"linux\",\"hostArch\":\"aarch64\",\"uptimeSec\":187200"
        ).utf8)))
        XCTAssertEqual(cloud.hostKind, .cloud)
        XCTAssertEqual(cloud.hostKindLabel, "Cloud")
        XCTAssertEqual(cloud.hostKind?.glyph, "cloud")
        XCTAssertEqual(cloud.hostOs, "linux")
        XCTAssertEqual(cloud.hostArch, "aarch64")
        XCTAssertEqual(cloud.uptimeSec, 187_200)
        XCTAssertEqual(cloud.formattedUptime, "2d 4h")
        XCTAssertEqual(cloud.metadataCaption, "Active 2d 4h")
        XCTAssertFalse(cloud.metadataCaption?.contains("aarch64") ?? false)

        let mac = try XCTUnwrap(HostCatalog.decode(Data(catalogJSON(
            ",\"hostKind\":\"mac\",\"hostOs\":\"macos\",\"hostArch\":\"arm64\",\"uptimeSec\":10800"
        ).utf8)))
        XCTAssertEqual(mac.hostKind, .mac)
        XCTAssertEqual(mac.hostKindLabel, "Mac")
        XCTAssertEqual(mac.hostKind?.glyph, "command")
        XCTAssertEqual(mac.formattedUptime, "3h")
        XCTAssertEqual(mac.metadataCaption, "Active 3h")
        XCTAssertFalse(mac.metadataCaption?.contains("arm64") ?? false)

        let linux = try XCTUnwrap(HostCatalog.decode(Data(catalogJSON(
            ",\"hostKind\":\"linux\",\"hostArch\":\"x86_64\""
        ).utf8)))
        XCTAssertEqual(linux.hostKind, .linux)
        XCTAssertEqual(linux.hostKindLabel, "Linux")
        XCTAssertEqual(linux.hostKind?.glyph, "terminal")
        XCTAssertEqual(linux.metadataCaption, "Online")
        XCTAssertFalse(linux.metadataCaption?.contains("x86_64") ?? false)

        // Unknown hostKind and invalid uptimeSec values are ignored safely.
        let unknown = try XCTUnwrap(HostCatalog.decode(Data(catalogJSON(
            ",\"hostKind\":\"windows\",\"hostOs\":\"  \",\"hostArch\":\"  \",\"uptimeSec\":-5"
        ).utf8)))
        XCTAssertNil(unknown.hostKind)
        XCTAssertNil(unknown.hostOs)
        XCTAssertNil(unknown.hostArch)
        XCTAssertNil(unknown.uptimeSec)
        XCTAssertNil(unknown.metadataCaption)

        let boolUptime = try XCTUnwrap(HostCatalog.decode(Data(catalogJSON(",\"uptimeSec\":true").utf8)))
        XCTAssertNil(boolUptime.uptimeSec)

        let floatUptime = try XCTUnwrap(HostCatalog.decode(Data(catalogJSON(",\"uptimeSec\":12.5").utf8)))
        XCTAssertNil(floatUptime.uptimeSec)

        let uptimeOnly = try XCTUnwrap(HostCatalog.decode(Data(catalogJSON(",\"uptimeSec\":720").utf8)))
        XCTAssertEqual(uptimeOnly.formattedUptime, "12m")
        XCTAssertEqual(uptimeOnly.metadataCaption, "Active 12m")

        // Uptime formatting boundaries.
        XCTAssertNil(HostCatalog.formatUptime(nil))
        XCTAssertEqual(HostCatalog.formatUptime(0), "0s")
        XCTAssertEqual(HostCatalog.formatUptime(45), "45s")
        XCTAssertEqual(HostCatalog.formatUptime(59), "59s")
        XCTAssertEqual(HostCatalog.formatUptime(60), "1m")
        XCTAssertEqual(HostCatalog.formatUptime(720), "12m")
        XCTAssertEqual(HostCatalog.formatUptime(10_800), "3h")
        XCTAssertEqual(HostCatalog.formatUptime(86_400), "1d")
        XCTAssertEqual(HostCatalog.formatUptime(187_200), "2d 4h")
    }

    func testFriendlyHostDisplayNamesStripLanAndLocalSuffixes() throws {
        XCTAssertEqual(HostCatalog.friendlyHostName("Mac.lan"), "Mac")
        XCTAssertEqual(HostCatalog.friendlyHostName("Anis-MacBook-Pro.local"), "Anis-MacBook-Pro")
        XCTAssertEqual(HostCatalog.friendlyHostName("Studio.LAN."), "Studio")
        XCTAssertEqual(HostCatalog.friendlyHostName("Mac Studio"), "Mac Studio")
        XCTAssertEqual(HostCatalog.friendlyHostName(".lan"), ".lan")
        XCTAssertEqual(HostCatalog.friendlyHostName("   "), "")

        let binding = HostBinding(
            deviceBytes: Data(repeating: 1, count: 16),
            hostID: "Mac.lan",
            label: "iPhone",
            routingID: Data(repeating: 2, count: 32),
            hostEd25519: Data(repeating: 3, count: 32),
            hostX25519: Data(repeating: 4, count: 32),
            relayURL: nil,
            lanURL: nil,
            capsMask: 31
        )
        XCTAssertEqual(binding.friendlyDisplayName, "Mac")
        XCTAssertEqual(binding.friendlyDisplayName(catalog: nil), "Mac")

        let cleanCatalog = HostCatalog(
            host: "Ani’s MacBook Pro.local",
            hostKind: .mac,
            caps: 31,
            features: [],
            maxRemoteSessions: 8,
            agents: [],
            repos: []
        )
        XCTAssertEqual(cleanCatalog.displayName, "Ani’s MacBook Pro")
        XCTAssertEqual(binding.friendlyDisplayName(catalog: cleanCatalog), "Ani’s MacBook Pro")

        // Tainted or empty catalog names fall back safely to HostBinding.friendlyDisplayName.
        let taintedCatalog = try XCTUnwrap(HostCatalog.decode(Data(catalogJSON().utf8)))
        XCTAssertEqual(binding.friendlyDisplayName(catalog: taintedCatalog), "Mac")
    }

    func testSpawnResultDecodingUsesFixedCodes() {
        let command = String(repeating: "0f", count: 16)
        XCTAssertEqual(spawnResult(command.uppercased(), ok: true, session: "abc").commandID, command)
        for code in ["rate_limited", "agent_unavailable", "repo_not_allowed", "limit_reached", "spawn_failed", "not_permitted"] {
            let result = spawnResult(command, ok: false, error: code)
            XCTAssertEqual(result.failure?.rawValue, code)
            XCTAssertFalse(result.failure?.message.isEmpty ?? true)
            XCTAssertFalse(result.failure?.message.contains("/") ?? true, "no paths in copy")
        }
        XCTAssertEqual(spawnResult(command, ok: false, error: "/etc/passwd leaked").failure, .unknown)
        XCTAssertNil(SpawnResult.decode(Data("{\"commandId\":\"short\",\"ok\":true,\"sessionId\":\"a\"}".utf8)))
        XCTAssertNil(SpawnResult.decode(Data("{\"commandId\":\"\(command)\",\"ok\":true}".utf8)))
        XCTAssertNil(SpawnResult.decode(Data("{\"commandId\":\"\(command)\",\"ok\":true,\"sessionId\":\"edith-host\"}".utf8)))
    }

    // MARK: Spawn operation

    func testSpawnOperationMatchesLockedOperationSpecAndEncodesThroughFFI() throws {
        let command = [UInt8](repeating: 7, count: 16)
        let operation = SpawnOperation(agentID: "codex", cwd: "/Users/ani/repos/os/engram", repoID: repoID, commandID: command)
        XCTAssertEqual(operation.commandHex, String(repeating: "07", count: 16))
        let envelope = SessionEnvelope(id: HostEvents.sessionID, epoch: 5, sequence: 9, body: operation.wireBody)
        let decoded = try XCTUnwrap(SessionEnvelope.decode(envelope.encode()))
        XCTAssertEqual(decoded.id, "edith-host")
        let spawn = try XCTUnwrap(((decoded.body as? WireObject)?["Control"] as? WireObject)?["Spawn"] as? WireObject)
        XCTAssertEqual(spawn["command_id"] as? [UInt8], command)
        let spec = try XCTUnwrap(spawn["operation"] as? WireObject)
        XCTAssertEqual(spec["harness"] as? String, "codex")
        XCTAssertEqual(spec["tool_name"] as? String, "Spawn")
        XCTAssertEqual(spec["argv"] as? [String], ["codex"], "argv is exactly the agent id; no prompt")
        XCTAssertEqual(spec["cwd"] as? String, "/Users/ani/repos/os/engram")
        XCTAssertEqual(spec["repo"] as? String, repoID)
        XCTAssertTrue(spec["target_path"] is NSNull)
        XCTAssertTrue(spec["content_sha256"] is NSNull)
        XCTAssertEqual((spec["env_delta"] as? [Any])?.count, 0)

        let custom = SpawnOperation(agentID: "claude", cwd: "/Users/ani/x", repoID: nil)
        let customSpec = ((custom.wireBody["Control"] as? WireObject)?["Spawn"] as? WireObject)?["operation"] as? WireObject
        XCTAssertTrue(customSpec?["repo"] is NSNull)
        XCTAssertNotEqual(custom.commandID, SpawnOperation(agentID: "claude", cwd: "/Users/ani/x", repoID: nil).commandID)
    }

    func testCustomPathValidation() {
        let home = "/Users/ani"
        XCTAssertEqual(try CustomPath.validate("~/repos/app/", home: home).get(), "/Users/ani/repos/app")
        XCTAssertEqual(try CustomPath.validate(" /Users/ani//repos/app ", home: home).get(), "/Users/ani/repos/app")
        XCTAssertEqual(CustomPath.validate("", home: home), .failure(.empty))
        XCTAssertEqual(CustomPath.validate("repos/app", home: home), .failure(.notAbsolute))
        XCTAssertEqual(CustomPath.validate("~/repos", home: nil), .failure(.unknownHome))
        XCTAssertEqual(CustomPath.validate("/Users/ani/../bob", home: home), .failure(.traversal))
        XCTAssertEqual(CustomPath.validate("/Users/ani/./x", home: home), .failure(.traversal))
        XCTAssertEqual(CustomPath.validate("/Users/ani/x\u{202E}", home: home), .failure(.invalidCharacters))
        XCTAssertEqual(CustomPath.validate("/Users/ani/x\ny", home: home), .failure(.invalidCharacters))
        XCTAssertEqual(CustomPath.validate("/Users/anirudh/x", home: home), .failure(.outsideHome))
        XCTAssertEqual(CustomPath.validate("/Users/ani", home: home), .failure(.outsideHome))
        XCTAssertEqual(CustomPath.validate("/" + String(repeating: "a", count: 1100), home: nil), .failure(.tooLong))
        XCTAssertEqual(try CustomPath.validate("/opt/x", home: nil).get(), "/opt/x")
    }

    // MARK: Coordinator

    private func coordinator(timeout: Duration = .seconds(10)) -> (SpawnSessionCoordinator, () -> [SpawnOperation], () -> [Data]) {
        let spawner = SpawnSessionCoordinator(timeout: timeout, promptDelay: .zero)
        var sent: [SpawnOperation] = []
        var typed: [Data] = []
        spawner.send = { sent.append($0) }
        spawner.deliver = { _, bytes in typed.append(bytes); return true }
        spawner.canDeliverPrompt = { true }
        return (spawner, { sent }, { typed })
    }

    private func attached(_ id: String, epoch: UInt64 = 4, patched: Bool = true) throws -> LiveSession {
        var session = LiveSession(id: id, epoch: epoch)
        _ = try session.apply(SessionEnvelope(id: id, epoch: epoch, sequence: 1,
                                              body: ["Event": ["Status": ["tier": "LivePty", "status": "Running"]]]))
        if patched {
            _ = try session.apply(SessionEnvelope(id: id, epoch: epoch, sequence: 2, body: ["Event": ["Output": [
                "TerminalPatch": ["rev": "1", "base_rev": NSNull(), "cols": 80, "rows": 1, "cursor_row": 0,
                                  "cursor_col": 0, "dirty_rows": [["row": 0, "text": "ready"]]]
            ]]]))
        }
        return session
    }

    func testResultThenSessionNavigatesAndTypesFirstInstructionOnce() async throws {
        let (spawner, sent, typed) = coordinator()
        let operation = SpawnOperation(agentID: "claude", cwd: "/Users/ani/x", repoID: nil)
        await spawner.start(operation, prompt: "  fix the failing test  ")
        XCTAssertEqual(sent().count, 1)
        XCTAssertEqual(spawner.phase, .submitting(commandID: operation.commandHex))
        spawner.handle(spawnResult(String(repeating: "ee", count: 16), ok: true, session: "other"))
        XCTAssertEqual(spawner.phase, .submitting(commandID: operation.commandHex), "unrelated command ignored")
        spawner.handle(spawnResult(operation.commandHex, ok: true, session: "new"))
        XCTAssertEqual(spawner.phase, .waitingForSession(commandID: operation.commandHex, sessionID: "new"))
        spawner.observe([try attached("new", patched: false)])
        XCTAssertEqual(spawner.phase, .started(.session("new", 4)))
        XCTAssertTrue(typed().isEmpty, "waits for the first frame before typing")
        spawner.observe([try attached("new")])
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(typed(), [Data("fix the failing test\r".utf8)])
        spawner.observe([try attached("new")])
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(typed().count, 1)
        XCTAssertEqual(spawner.consumeDestination(), .session("new", 4))
        XCTAssertNil(spawner.consumeDestination(), "navigation consumed once")
    }

    func testSessionBeforeResultAlsoCorrelates() async throws {
        let (spawner, _, typed) = coordinator()
        let operation = SpawnOperation(agentID: "codex", cwd: "/Users/ani/x", repoID: nil)
        await spawner.start(operation, prompt: nil)
        spawner.observe([try attached("early")])
        XCTAssertEqual(spawner.phase, .submitting(commandID: operation.commandHex))
        spawner.handle(spawnResult(operation.commandHex, ok: true, session: "early"))
        XCTAssertEqual(spawner.phase, .started(.session("early", 4)))
        XCTAssertTrue(typed().isEmpty)
    }

    func testFailureCodesMapToNoticesAndNeverRetry() async {
        let (spawner, sent, _) = coordinator()
        let operation = SpawnOperation(agentID: "aider", cwd: "/Users/ani/x", repoID: nil)
        await spawner.start(operation, prompt: "x")
        spawner.handle(spawnResult(operation.commandHex, ok: false, error: "repo_not_allowed"))
        XCTAssertEqual(spawner.phase, .failed(.repoNotAllowed))
        XCTAssertEqual(sent().count, 1)
        spawner.reset()
        XCTAssertEqual(spawner.phase, .idle)

        let failing = SpawnSessionCoordinator(timeout: .seconds(10), promptDelay: .zero)
        failing.send = { _ in throw RelayFailure.disconnected }
        await failing.start(operation, prompt: nil)
        XCTAssertEqual(failing.phase, .failed(.undelivered))
    }

    func testTimeoutOffersCheckStatusWithoutResending() async throws {
        let (spawner, sent, _) = coordinator(timeout: .milliseconds(30))
        var checks = 0
        spawner.onCheckStatus = { checks += 1 }
        let operation = SpawnOperation(agentID: "gemini", cwd: "/Users/ani/x", repoID: nil)
        await spawner.start(operation, prompt: nil)
        try await Task.sleep(for: .milliseconds(120))
        XCTAssertEqual(spawner.phase, .timedOut(commandID: operation.commandHex, sessionID: nil))
        await spawner.checkStatus()
        XCTAssertEqual(checks, 1)
        XCTAssertEqual(sent().count, 1, "Spawn is never retried automatically")
        await spawner.start(SpawnOperation(agentID: "gemini", cwd: "/Users/ani/x", repoID: nil), prompt: nil)
        XCTAssertEqual(sent().count, 2, "only an explicit new request sends again")

        // A late result after timeout still correlates.
        let late = SpawnOperation(agentID: "gemini", cwd: "/Users/ani/y", repoID: nil)
        let (other, _, _) = coordinator(timeout: .milliseconds(20))
        await other.start(late, prompt: nil)
        try await Task.sleep(for: .milliseconds(80))
        other.handle(spawnResult(late.commandHex, ok: true, session: "late"))
        other.observe([try attached("late")])
        XCTAssertEqual(other.phase, .started(.session("late", 4)))
    }

    func testFirstInstructionBecomesDraftWithoutKeyboardOrWhenMultiline() async throws {
        let (spawner, _, typed) = coordinator()
        spawner.canDeliverPrompt = { false }
        let operation = SpawnOperation(agentID: "claude", cwd: "/Users/ani/x", repoID: nil)
        await spawner.start(operation, prompt: "review the diff")
        spawner.handle(spawnResult(operation.commandHex, ok: true, session: "s1"))
        spawner.observe([try attached("s1")])
        XCTAssertTrue(typed().isEmpty)
        XCTAssertEqual(spawner.takeDraft(for: "s1"), "review the diff")
        XCTAssertNil(spawner.takeDraft(for: "s1"))

        let (multi, _, multiTyped) = coordinator()
        let second = SpawnOperation(agentID: "claude", cwd: "/Users/ani/x", repoID: nil)
        await multi.start(second, prompt: "line one\nline two")
        multi.handle(spawnResult(second.commandHex, ok: true, session: "s2"))
        multi.observe([try attached("s2")])
        XCTAssertTrue(multiTyped().isEmpty, "never silently flattened")
        // Non-destructive read keeps the draft available across SwiftUI re-renders until cleared.
        XCTAssertEqual(multi.draft(for: "s2"), "line one\nline two")
        XCTAssertEqual(multi.draft(for: "s2"), "line one\nline two")
        multi.clearDraft(for: "s2")
        XCTAssertNil(multi.draft(for: "s2"))

        // forceReset clears in-flight state and buffered drafts (e.g. on host switch or sign-out).
        let (busy, _, _) = coordinator(timeout: .seconds(10))
        busy.canDeliverPrompt = { false }
        let third = SpawnOperation(agentID: "claude", cwd: "/Users/ani/x", repoID: nil)
        await busy.start(third, prompt: "keep secret")
        XCTAssertTrue(busy.isBusy)
        busy.forceReset()
        XCTAssertFalse(busy.isBusy)
        XCTAssertEqual(busy.phase, .idle)
        XCTAssertTrue(busy.drafts.isEmpty)
    }
}
