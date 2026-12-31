import CryptoKit
import XCTest
@testable import Edith

final class SessionEventsTests: XCTestCase {
    private let sessionID = "sample"
    private let epoch = UInt64.max - 3
    private let gateID = String(repeating: "12", count: 16)

    private func event(_ body: WireObject, seq: UInt64) throws -> SessionEnvelope {
        let envelope = SessionEnvelope(id: sessionID, epoch: epoch, sequence: seq, body: ["Event": body])
        return try XCTUnwrap(SessionEnvelope.decode(envelope.encode()))
    }

    func testSessionIsolationOrderAndRecovery() throws {
        var session = LiveSession(id: sessionID, epoch: epoch)
        let status = try event(["Status": ["tier": "LivePty", "status": "Running"]], seq: 2)
        XCTAssertNil(try session.apply(status))
        XCTAssertEqual(session.tier, "LivePty")
        let stale = try event(["Status": ["tier": "NativeRpc", "status": "Idle"]], seq: 1)
        XCTAssertNil(try session.apply(stale))
        XCTAssertEqual(session.status, "Running")
        var other = LiveSession(id: sessionID, epoch: 13)
        XCTAssertThrowsError(try other.apply(status))
        var different = LiveSession(id: "another", epoch: epoch)
        XCTAssertThrowsError(try different.apply(status))

        XCTAssertNil(try session.apply(event(["Output": ["Text": "Hello"]], seq: 3)))
        XCTAssertNil(try session.apply(event(["Output": ["Diff": "+world"]], seq: 4)))
        XCTAssertEqual(session.output.map(\.text), ["Hello", "+world"])
        var patch: WireObject = ["rev": "9", "base_rev": 8, "cols": 80, "rows": 24,
                                 "cursor_col": 2, "cursor_row": 1, "dirty_rows": [["row": 0, "text": "$ "]]]
        let gap = try event(["Output": ["TerminalPatch": patch]], seq: 5)
        let request = try XCTUnwrap(session.apply(gap))
        XCTAssertNotNil((request["Control"] as? WireObject)?["RequestSnapshot"])
        XCTAssertNil(session.screen.revision)
        patch["base_rev"] = NSNull()
        XCTAssertNil(try session.apply(event(["Output": ["TerminalPatch": patch]], seq: 6)))
        XCTAssertEqual(session.screen.lines.first, "$ ")
        XCTAssertFalse(session.awaitingSnapshot)

        let resume = try SessionEnvelope(id: session.id, epoch: epoch, sequence: 1,
                                         body: session.resumeBody).encode()
        let body = try XCTUnwrap(SessionEnvelope.decode(resume)?.body as? WireObject)
        let cursor = try XCTUnwrap(body["ResumeFrom"] as? WireObject)
        XCTAssertEqual(cursor["session_epoch"] as? String, String(epoch))
        XCTAssertEqual(cursor["last_seq"] as? Int, 6)
        XCTAssertEqual(cursor["display_profile"] as? String, "RichMobile")
    }

    func testSignedDecisionThroughFFIAndResolution() throws {
        let gate: WireObject = [
            "gate_id": gateID, "kind": "Question", "summary": "Continue?", "taint": "",
            "expires_at_ms": Int64(Date().timeIntervalSince1970 * 1000) + 60_000,
            "operation_digest": [UInt8](repeating: 21, count: 32), "boot_epoch": String(UInt64.max)
        ]
        var session = LiveSession(id: sessionID, epoch: epoch)
        XCTAssertNil(try session.apply(event(["DecisionGate": gate], seq: 1)))
        let challenge = try XCTUnwrap(session.gates.first)
        let host = HostBinding(deviceBytes: Data(count: 16), hostID: "test", label: "test",
                               routingID: Data(count: 32), hostEd25519: Data(repeating: 31, count: 32),
                               hostX25519: Data(count: 32), relayURL: nil, lanURL: nil, capsMask: 7)
        let key = P256.Signing.PrivateKey()
        XCTAssertThrowsError(try challenge.signedControl(.approve, sessionID: sessionID, epoch: epoch,
                                                        binding: host, key: key))
        var nonces = Set<Data>()
        for _ in 0..<2 {
            let command = try challenge.signedControl(.reply(" yes "), sessionID: sessionID,
                                                      epoch: epoch, binding: host, key: key)
            let frame = try SessionEnvelope(id: sessionID, epoch: epoch, sequence: 2, body: command).encode()
            let body = try XCTUnwrap(SessionEnvelope.decode(frame)?.body as? WireObject)
            let control = try XCTUnwrap(body["Control"] as? WireObject)
            let decide = try XCTUnwrap(control["Decide"] as? WireObject)
            let decision = try XCTUnwrap(decide["decision"] as? WireObject)
            let signature = try XCTUnwrap(decision["signature"] as? WireObject)
            let raw = Data(try XCTUnwrap(signature["bytes"] as? [UInt8]))
            nonces.insert(Data(try XCTUnwrap(decision["nonce"] as? [UInt8])))
            XCTAssertEqual(try MobileFFI.normalizeP256LowS(raw), raw)
            XCTAssertEqual((decision["decision"] as? WireObject)?["Reply"] as? String, " yes ")
            let context: WireObject = ["host_ed25519_pub": Array(host.hostEd25519), "session_id": sessionID,
                                       "session_epoch": String(epoch), "boot_epoch": String(UInt64.max)]
            let bytes = try MobileFFI.gateSigningBytes(context: JSONSerialization.data(withJSONObject: context),
                                                        decision: JSONSerialization.data(withJSONObject: decision))
            let parsed = try P256.Signing.ECDSASignature(rawRepresentation: raw)
            XCTAssertTrue(key.publicKey.isValidSignature(parsed, for: bytes))
        }
        XCTAssertEqual(nonces.count, 2)
        let resolved: WireObject = ["gate_id": gateID, "decision": ["Reply": " yes "]]
        XCTAssertNil(try session.apply(event(["GateResolved": resolved], seq: 3)))
        XCTAssertTrue(session.gates.isEmpty)
        XCTAssertEqual(session.output.last?.kind, .resolution)
    }

    func testGatePresentationParsesPrefixRepoAndCodeHeuristic() throws {
        let stopGate = try SessionGate([
            "gate_id": gateID,
            "kind": "Permission",
            "summary": "Stop · The iOS fix is live on `main`.",
            "repo": "/Users/anirudhmadhavan/repos/os/engram",
            "taint": "",
            "expires_at_ms": Int64(Date().timeIntervalSince1970 * 1000) + 60_000,
            "operation_digest": [UInt8](repeating: 21, count: 32),
            "boot_epoch": "1"
        ])
        XCTAssertEqual(stopGate.parsedSummary.prefix, "Stop")
        XCTAssertEqual(stopGate.parsedSummary.body, "The iOS fix is live on `main`.")
        XCTAssertEqual(stopGate.displayKindTitle, "Agent response")
        XCTAssertNil(stopGate.toolBadge)
        XCTAssertFalse(stopGate.bodyIsCode)
        XCTAssertEqual(stopGate.shortRepoName, "engram")

        let bashGate = try SessionGate([
            "gate_id": gateID,
            "kind": "Permission",
            "summary": "Bash · bun test",
            "repo": "/Users/anirudhmadhavan/repos/os/engram",
            "taint": "",
            "expires_at_ms": Int64(Date().timeIntervalSince1970 * 1000) + 60_000,
            "operation_digest": [UInt8](repeating: 21, count: 32),
            "boot_epoch": "1"
        ])
        XCTAssertEqual(bashGate.parsedSummary.prefix, "Bash")
        XCTAssertEqual(bashGate.parsedSummary.body, "bun test")
        XCTAssertEqual(bashGate.displayKindTitle, "Permission request")
        XCTAssertEqual(bashGate.toolBadge, "Bash")
        XCTAssertTrue(bashGate.bodyIsCode)

        // Replacement char + blockquote / bold markdown in prose headlines must clean up cleanly
        // without corrupting shell redirections in Bash gates.
        let messyProseGate = try SessionGate([
            "gate_id": gateID,
            "kind": "Permission",
            "summary": "Stop · Updated message for the thread:\u{FFFD}> since the **india** switch",
            "repo": "/Users/anirudhmadhavan/repos/os/engram",
            "taint": "",
            "expires_at_ms": Int64(Date().timeIntervalSince1970 * 1000) + 60_000,
            "operation_digest": [UInt8](repeating: 21, count: 32),
            "boot_epoch": "1"
        ])
        XCTAssertFalse(messyProseGate.displayHeadline.contains("\u{FFFD}"))
        XCTAssertEqual(messyProseGate.displayHeadline, "Updated message for the thread: since the india switch")

        let redirectBashGate = try SessionGate([
            "gate_id": gateID,
            "kind": "Permission",
            "summary": "Bash · git diff origin/main > /tmp/r14.diff",
            "repo": "/Users/anirudhmadhavan/repos/os/engram",
            "taint": "",
            "expires_at_ms": Int64(Date().timeIntervalSince1970 * 1000) + 60_000,
            "operation_digest": [UInt8](repeating: 21, count: 32),
            "boot_epoch": "1"
        ])
        XCTAssertEqual(redirectBashGate.displayHeadline, "git diff origin/main > /tmp/r14.diff")

        let focusedActivity = LiveSessionActivity.decode([
            "phase": "waiting",
            "detail": "Waiting for approval",
            "macFocused": true
        ])
        XCTAssertEqual(focusedActivity?.macFocused, true)
        let unfocusedActivity = LiveSessionActivity.decode([
            "phase": "waiting",
            "detail": "Waiting for approval"
        ])
        XCTAssertEqual(unfocusedActivity?.macFocused, false)
    }

    // MARK: TranscriptExt (tag 9)

    private func transcriptEnvelope(_ batch: WireObject, seq: UInt64) throws -> SessionEnvelope {
        let envelope = SessionEnvelope(id: sessionID, epoch: epoch, sequence: seq, body: ["Transcript": ["Batch": batch]])
        return try XCTUnwrap(SessionEnvelope.decode(envelope.encode()))
    }

    func testTranscriptDecodesThroughFFIWithNumberAndStringIntegers() throws {
        var session = LiveSession(id: sessionID, epoch: epoch)
        let numericBatch: WireObject = [
            "cursor": 1024,
            "entries": [
                [
                    "id": "u1",
                    "role": "User",
                    "title": NSNull(),
                    "body": "Run tests",
                    "is_error": false,
                    "timestamp_ms": 1_700_000_000_100
                ] as WireObject,
                [
                    "id": "t1",
                    "role": "Thinking",
                    "title": "Reasoning",
                    "body": "Checking failing target",
                    "is_error": false,
                    "timestamp_ms": 1_700_000_000_110
                ] as WireObject,
                [
                    "id": "tu1",
                    "role": "ToolUse",
                    "title": "Bash",
                    "body": "cargo test",
                    "is_error": false,
                    "timestamp_ms": 1_700_000_000_120
                ] as WireObject
            ]
        ]
        let frame1 = try SessionEnvelope(
            id: sessionID, epoch: epoch, sequence: 1,
            body: ["Transcript": ["Batch": numericBatch]]
        ).encode()
        XCTAssertEqual(frame1[2], 9, "TranscriptExt wire tag must be 9")
        let env1 = try XCTUnwrap(SessionEnvelope.decode(frame1))
        XCTAssertNil(try session.apply(env1))
        XCTAssertEqual(session.transcriptCursor, 1024)
        XCTAssertEqual(session.transcript.map(\.id), ["u1", "t1", "tu1"])
        XCTAssertEqual(session.transcript.map(\.role), [.user, .thinking, .toolUse])
        XCTAssertNil(session.transcript[0].title)
        XCTAssertEqual(session.transcript[2].title, "Bash")

        let bigCursor: UInt64 = 9_007_199_254_740_993
        let stringBatch: WireObject = [
            "cursor": String(bigCursor),
            "entries": [
                [
                    "id": "tr1",
                    "role": "ToolResult",
                    "title": "Bash",
                    "body": "exit code 1",
                    "is_error": true,
                    "timestamp_ms": "1700000000130"
                ] as WireObject,
                [
                    "id": "d1",
                    "role": "Diff",
                    "title": "src/lib.rs",
                    "body": "-old\n+new",
                    "is_error": false,
                    "timestamp_ms": "1700000000140"
                ] as WireObject,
                [
                    "id": "a1",
                    "role": "Assistant",
                    "title": NSNull(),
                    "body": "Updated the check.",
                    "is_error": false,
                    "timestamp_ms": "1700000000150"
                ] as WireObject,
                [
                    "id": "s1",
                    "role": "System",
                    "title": NSNull(),
                    "body": "Session resumed",
                    "is_error": false,
                    "timestamp_ms": "1700000000160"
                ] as WireObject
            ]
        ]
        XCTAssertNil(try session.apply(try transcriptEnvelope(stringBatch, seq: 2)))
        XCTAssertEqual(session.transcriptCursor, bigCursor)
        XCTAssertEqual(session.transcript.count, 7)
        XCTAssertEqual(session.transcript.map(\.role), [.user, .thinking, .toolUse, .toolResult, .diff, .assistant, .system])
        XCTAssertTrue(session.transcript[3].isError)
        XCTAssertEqual(session.transcript[3].timestampMS, 1_700_000_000_130)
        XCTAssertEqual(session.transcript[4].title, "src/lib.rs")
    }

    func testTranscriptDedupChronologicalOrderAndTieStability() throws {
        var session = LiveSession(id: sessionID, epoch: epoch)
        let batch1: WireObject = [
            "cursor": "10",
            "entries": [
                ["id": "b", "role": "Assistant", "title": NSNull(), "body": "second", "is_error": false, "timestamp_ms": 200] as WireObject,
                ["id": "a", "role": "User", "title": NSNull(), "body": "first", "is_error": false, "timestamp_ms": 100] as WireObject,
                ["id": "c", "role": "System", "title": NSNull(), "body": "tie-1", "is_error": false, "timestamp_ms": 200] as WireObject
            ]
        ]
        XCTAssertNil(try session.apply(SessionEnvelope(id: sessionID, epoch: epoch, sequence: 1, body: ["Transcript": ["Batch": batch1]])))
        XCTAssertEqual(session.transcript.map(\.id), ["a", "b", "c"])

        // Update "b" in place and add another tie at 200ms.
        let batch2: WireObject = [
            "cursor": "20",
            "entries": [
                ["id": "b", "role": "Assistant", "title": "Updated", "body": "second-v2", "is_error": false, "timestamp_ms": 200] as WireObject,
                ["id": "d", "role": "System", "title": NSNull(), "body": "tie-2", "is_error": false, "timestamp_ms": 200] as WireObject
            ]
        ]
        XCTAssertNil(try session.apply(SessionEnvelope(id: sessionID, epoch: epoch, sequence: 2, body: ["Transcript": ["Batch": batch2]])))
        XCTAssertEqual(session.transcript.map(\.id), ["a", "b", "c", "d"])
        XCTAssertEqual(session.transcript[1].body, "second-v2")
        XCTAssertEqual(session.transcript[1].title, "Updated")
    }

    func testTranscriptCapsAt200DroppingOldest() throws {
        var session = LiveSession(id: sessionID, epoch: epoch)
        var seq: UInt64 = 1
        for start in stride(from: 0, to: 224, by: 32) {
            let entries: [WireObject] = (start..<min(start + 32, 224)).map { idx in
                [
                    "id": "e\(idx)",
                    "role": "Assistant",
                    "title": NSNull(),
                    "body": "message \(idx)",
                    "is_error": false,
                    "timestamp_ms": 1_000 + idx
                ]
            }
            let batch: WireObject = ["cursor": String(start + entries.count), "entries": entries]
            XCTAssertNil(try session.apply(try transcriptEnvelope(batch, seq: seq)))
            seq += 1
        }
        XCTAssertEqual(session.transcript.count, LiveSession.maxTranscriptItems)
        XCTAssertEqual(session.transcript.first?.id, "e24")
        XCTAssertEqual(session.transcript.last?.id, "e223")
    }

    func testTranscriptIgnoresMalformedPayloadsSafely() throws {
        var session = LiveSession(id: sessionID, epoch: epoch)
        let valid: WireObject = [
            "cursor": 50,
            "entries": [
                ["id": "ok-1", "role": "User", "title": NSNull(), "body": "hello", "is_error": false, "timestamp_ms": 10] as WireObject
            ]
        ]
        XCTAssertNil(try session.apply(SessionEnvelope(id: sessionID, epoch: epoch, sequence: 1, body: ["Transcript": ["Batch": valid]])))

        let malformedBodies: [Any] = [
            "not-a-dict",
            ["Wrong": [:]],
            ["Batch": "not-a-dict"],
            ["Batch": ["cursor": "nope", "entries": []]],
            ["Batch": ["cursor": true, "entries": []]],
            ["Batch": ["cursor": 60, "entries": "not-an-array"]],
            ["Batch": ["cursor": 70, "entries": [["id": "", "role": "User", "title": NSNull(), "body": "x", "is_error": false, "timestamp_ms": 20]]]],
            ["Batch": ["cursor": 80, "entries": [["id": "x1", "role": "Unknown", "title": NSNull(), "body": "x", "is_error": false, "timestamp_ms": 20]]]],
            ["Batch": ["cursor": 90, "entries": [["id": "x2", "role": "User", "title": NSNull(), "body": "x", "is_error": 1, "timestamp_ms": 20]]]],
            ["Batch": ["cursor": 95, "entries": [["id": "x3", "role": "User", "title": 42, "body": "x", "is_error": false, "timestamp_ms": 20]]]],
            ["Batch": ["cursor": 99, "entries": [["id": "x4", "role": "User", "title": NSNull(), "body": 123, "is_error": false, "timestamp_ms": 20]]]]
        ]
        var seq: UInt64 = 2
        for body in malformedBodies {
            let env = SessionEnvelope(id: sessionID, epoch: epoch, sequence: seq, body: ["Transcript": body])
            XCTAssertNil(try session.apply(env))
            seq += 1
        }
        XCTAssertEqual(session.transcript.count, 1)
        XCTAssertEqual(session.transcript.first?.id, "ok-1")
        XCTAssertEqual(session.transcriptCursor, 50)
        // Output fallback remains untouched when transcript entries are present or absent.
        XCTAssertTrue(session.output.isEmpty)
    }

    @MainActor
    func testRelayRoutesAndIngestsTranscriptEnvelopes() throws {
        let env = SessionEnvelope(
            id: sessionID, epoch: epoch, sequence: 1,
            body: ["Transcript": ["Batch": [
                "cursor": "42",
                "entries": [
                    ["id": "r1", "role": "Assistant", "title": NSNull(), "body": "Ready.", "is_error": false, "timestamp_ms": "1700000000000"] as WireObject
                ]
            ]]]
        )
        XCTAssertEqual(EdithRelaySession.route(env), .session)

        let relay = EdithRelaySession()
        let host = CapabilityTests.binding(caps: 31)
        relay.installForTesting(binding: host, state: .connected, sessions: [])
        try relay.ingestSessionForTesting(env)
        XCTAssertEqual(relay.sessions.count, 1)
        XCTAssertEqual(relay.sessions[0].transcriptCursor, 42)
        XCTAssertEqual(relay.sessions[0].transcript.map(\.body), ["Ready."])
    }

    func testFleetViewSortsInteractiveSessionsFirstAndFlagsBackgroundBots() throws {
        var bot = LiveSession(id: "bot-1", epoch: epoch)
        bot.label = "Grok Bot"
        bot.tier = "ObservedHook"
        bot.status = "Running"

        var obs = LiveSession(id: "obs-1", epoch: epoch)
        obs.label = "Antigravity"
        obs.tier = "ObservedHook"
        obs.status = "Running"

        var rpc = LiveSession(id: "rpc-1", epoch: epoch)
        rpc.label = "Claude Code"
        rpc.tier = "NativeRpc"
        rpc.status = "Running"

        var pty = LiveSession(id: "pty-1", epoch: epoch)
        pty.label = "Codex"
        pty.tier = "LivePty"
        pty.status = "Running"

        let sorted = FleetView.sortSessions([bot, obs, rpc, pty])
        XCTAssertEqual(sorted.map(\.id), ["pty-1", "rpc-1", "obs-1", "bot-1"])
        XCTAssertTrue(FleetView.isBackgroundBot(bot))
        XCTAssertFalse(FleetView.isBackgroundBot(obs))
        XCTAssertFalse(FleetView.isBackgroundBot(rpc))
    }

    func testLocalSteerAppendAndTranscriptDedupReplacement() throws {
        var session = LiveSession(id: sessionID, epoch: epoch)
        let cmdID = "0123456789abcdef0123456789abcdef"
        session.appendLocalSteer("  run cargo test  ", commandID: cmdID, timestampMS: 1_700_000_000_000)
        XCTAssertEqual(session.transcript.map(\.id), ["steer-\(cmdID)"])
        XCTAssertEqual(session.transcript.map(\.body), ["run cargo test"])

        // Daemon echoes exact steer-* + steer-status-* with same command_id.
        let echoEnv = SessionEnvelope(
            id: sessionID, epoch: epoch, sequence: 1,
            body: ["Transcript": ["Batch": [
                "cursor": "0",
                "entries": [
                    ["id": "steer-\(cmdID)", "role": "User", "title": NSNull(), "body": "run cargo test", "is_error": false, "timestamp_ms": "1700000000100"] as WireObject,
                    ["id": "steer-status-\(cmdID)", "role": "System", "title": NSNull(), "body": "Sent to Claude Code — resuming session…", "is_error": false, "timestamp_ms": "1700000000100"] as WireObject
                ]
            ]]]
        )
        XCTAssertNil(try session.apply(echoEnv))
        XCTAssertEqual(session.transcript.map(\.id), ["steer-\(cmdID)", "steer-status-\(cmdID)"])

        // Real provider JSONL User turn arrives within 120s (even with prefix) -> removes both temp entries.
        let realEnv = SessionEnvelope(
            id: sessionID, epoch: epoch, sequence: 2,
            body: ["Transcript": ["Batch": [
                "cursor": "5",
                "entries": [
                    ["id": "cc-1-10-0", "role": "User", "title": NSNull(), "body": "[Operator steering via Engram]: run cargo test", "is_error": false, "timestamp_ms": "1700000005000"] as WireObject
                ]
            ]]]
        )
        XCTAssertNil(try session.apply(realEnv))
        XCTAssertEqual(session.transcript.map(\.id), ["cc-1-10-0"])
        XCTAssertEqual(session.transcriptCursor, 5)
    }

    func testTierNamesUseZeroJargonPlainEnglishLabels() {
        var pty = LiveSession(id: "s-pty", epoch: epoch)
        pty.tier = "LivePty"
        XCTAssertEqual(pty.tierName, "Interactive")

        var rpc = LiveSession(id: "s-rpc", epoch: epoch)
        rpc.tier = "NativeRpc"
        XCTAssertEqual(rpc.tierName, "Interactive")

        var observed = LiveSession(id: "s-obs", epoch: epoch)
        observed.tier = "ObservedHook"
        XCTAssertEqual(observed.tierName, "View only")

        let fallback = LiveSession(id: "s-none", epoch: epoch)
        XCTAssertEqual(fallback.tierName, "Agent")
    }
}
