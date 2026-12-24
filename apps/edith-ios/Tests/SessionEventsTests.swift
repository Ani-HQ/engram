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
    }
}
