import Foundation
import XCTest
@testable import Edith

@MainActor
final class AuditFixTests: XCTestCase {
    private func decodeRequest(_ json: [String: Any]) throws -> AttentionRequest {
        try JSONDecoder().decode(AttentionRequest.self, from: JSONSerialization.data(withJSONObject: json))
    }

    private func baseJSON(
        id: String = "ear_" + String(repeating: "ab", count: 16),
        source: String = "native",
        status: String = "pending",
        canDecide: Bool = true,
        expiresAt: Any? = NSNull(),
        createdAt: String = "2024-01-01T00:00:00Z"
    ) -> [String: Any] {
        [
            "id": id,
            "title": "Run command",
            "summary": "Check build",
            "source": source,
            "kind": "permission",
            "product": "claude-code",
            "status": status,
            "operationDigest": String(repeating: "cd", count: 32),
            "scopeRedacted": false,
            "operation": ["tool": "Bash", "command": "swift test"],
            "canDecide": canDecide,
            "expiresAt": expiresAt ?? NSNull(),
            "createdAt": createdAt
        ]
    }

    func testReportedCheckpointDoesNotExpireAfter24Hours() throws {
        let now = Date(timeIntervalSince1970: 1_704_240_000) // ~2 days after 2024-01-01
        let reported = try decodeRequest(baseJSON(
            id: "erp_0123456789abcdef0123456789abcdef_fedcba9876543210fedcba9876543210_b_0",
            source: "reported",
            status: "pending",
            canDecide: false
        ))
        XCTAssertFalse(reported.isExpired(relativeTo: now), "open checkpoint reports stay current until superseded")

        let nativeLegacy = try decodeRequest(baseJSON(
            source: "native",
            status: "pending",
            canDecide: true
        ))
        XCTAssertTrue(nativeLegacy.isExpired(relativeTo: now), "legacy native execution requests expire after 24h when expiresAt is nil")

        let reportedExecution = try decodeRequest(baseJSON(
            source: "reported",
            status: "pending",
            canDecide: false
        ))
        XCTAssertTrue(reportedExecution.isExpired(relativeTo: now), "ear_ execution requests expire after 24h when expiresAt is nil regardless of source")

        let superseded = try decodeRequest(baseJSON(
            id: "erp_0123456789abcdef0123456789abcdef_fedcba9876543210fedcba9876543210_b_0",
            source: "reported",
            status: "superseded",
            canDecide: false
        ))
        XCTAssertTrue(superseded.isExpired(relativeTo: now))
    }

    func testEvidenceProvenanceDistinguishesUnverifiedSource() throws {
        let native = try decodeRequest(baseJSON(source: "native"))
        let reported = try decodeRequest(baseJSON(source: "reported"))
        let unknown = try decodeRequest(baseJSON(source: "webhook_other"))

        XCTAssertEqual(native.provenance, .native)
        XCTAssertEqual(reported.provenance, .reported)
        XCTAssertEqual(unknown.provenance, .unverified)
        XCTAssertEqual(unknown.provenance.detailLabel, "Unverified context")
        XCTAssertTrue(unknown.metadataLine.hasPrefix("Unverified · "))
    }

    func testAttentionClassificationSeparatesAwaitingConfirmationFromReview() throws {
        let future = ISO8601DateFormatter().string(from: Date().addingTimeInterval(3600))
        let actionable = try decodeRequest(baseJSON(status: "pending", canDecide: true, expiresAt: future))
        let queued = try decodeRequest(baseJSON(status: "decision_queued", canDecide: false, expiresAt: future))
        let returned = try decodeRequest(baseJSON(status: "decision_returned", canDecide: false, expiresAt: future))
        let acked = try decodeRequest(baseJSON(status: "acknowledged", canDecide: false, expiresAt: future))
        let readOnly = try decodeRequest(baseJSON(
            id: "erp_0123456789abcdef0123456789abcdef_fedcba9876543210fedcba9876543210_b_0",
            source: "reported",
            status: "pending",
            canDecide: false
        ))

        XCTAssertTrue(actionable.needsReview)
        XCTAssertTrue(readOnly.needsReview)
        XCTAssertFalse(queued.needsReview)
        XCTAssertFalse(returned.needsReview)
        XCTAssertFalse(acked.needsReview)

        XCTAssertTrue(queued.isAwaitingConfirmation)
        XCTAssertTrue(queued.includedInAllInbox)
        XCTAssertTrue(returned.includedInAllInbox)
        XCTAssertTrue(acked.includedInAllInbox)
    }

    func testNotificationManagerIsPushActiveRequiresAuthAndRegistration() {
        let manager = NotificationManager()
        manager.installForTesting(authorizationStatus: .denied, pushRegistered: true)
        XCTAssertFalse(manager.isPushActive, "revoked OS permission must clear active push status")

        manager.installForTesting(authorizationStatus: .authorized, pushRegistered: false)
        XCTAssertFalse(manager.isPushActive)

        manager.installForTesting(authorizationStatus: .authorized, pushRegistered: true)
        XCTAssertTrue(manager.isPushActive)
    }

    func testComposerDraftMutationPublishesObjectWillChange() {
        let model = AppModel()
        var changes = 0
        let cancellable = model.objectWillChange.sink { _ in changes += 1 }
        defer { cancellable.cancel() }

        let key = model.composerDraftKey(sessionID: "s1", epoch: 1)
        model.setComposerDraft("hello", for: key)
        XCTAssertEqual(changes, 1, "setting a draft must publish objectWillChange")
        model.setComposerDraft("hello", for: key)
        XCTAssertEqual(changes, 1, "setting the same draft must not emit redundant invalidations")
        model.setComposerDraft("", for: key)
        XCTAssertEqual(changes, 2, "clearing a draft must publish objectWillChange")
    }

    func testSpawnCoordinatorForceResetCancelsDelayedPrompt() async throws {
        let coordinator = SpawnSessionCoordinator(timeout: .seconds(5), promptDelay: .milliseconds(80))
        var delivered = 0
        coordinator.send = { _ in }
        coordinator.canDeliverPrompt = { true }
        coordinator.deliver = { _, _ in
            delivered += 1
            return false
        }

        let op = SpawnOperation(agentID: "claude-code", cwd: "/Users/test/repo", repoID: "repo1")
        await coordinator.start(op, prompt: "hello world")
        coordinator.handle(SpawnResult(commandID: op.commandHex, ok: true, sessionID: "pty1", failure: nil))

        var session = LiveSession(id: "pty1", epoch: 1)
        session.tier = "LivePty"
        session.status = "Running"
        let patchJSON = try JSONSerialization.data(withJSONObject: [
            "session_id": "pty1", "session_epoch": 1, "seq": 1, "timestamp_ms": 1,
            "body": ["Event": ["Output": ["TerminalPatch": [
                "rev": "1", "base_rev": NSNull(), "cols": 80, "rows": 24,
                "cursor_row": 0, "cursor_col": 0,
                "dirty_rows": [["row": 0, "text": "ready"]]
            ]]]]
        ] as [String: Any])
        // Strip the 16-byte envelope prefix to match the standalone postcard TerminalPatch payload.
        let encoded = try MobileFFI.encodeEnvelope(patchJSON)
        // Session id "pty1" is 4 bytes (vs "s" 1 byte in TerminalScreenTests), so header is 19 bytes.
        let snapshotPayload = Data(encoded.dropFirst(19))
        _ = try session.apply(SessionEnvelope(id: "pty1", epoch: 1, sequence: 1, body: [
            "Event": ["Output": ["SnapshotChunk": [
                "snapshot_id": "1",
                "rev": "1",
                "part": 0,
                "total": 1,
                "data": Array(snapshotPayload)
            ]]]
        ]))
        XCTAssertEqual(session.screen.revision, 1, "valid SnapshotChunk must install screen revision 1")
        coordinator.observe([session])
        XCTAssertTrue(coordinator.hasPendingPrompt)
        XCTAssertTrue(coordinator.hasCurrentPendingPrompt)

        coordinator.forceReset()
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(delivered, 0, "delayed prompt must not fire after forceReset")
        XCTAssertNil(coordinator.draft(for: "pty1"), "forceReset must prevent repopulating drafts")
    }

    func testLiveSessionDecodesRepoFromDescriptor() throws {
        var session = LiveSession(id: "pty1", epoch: 1)
        let meta = "\u{1e}edith-session:{\"label\":\"Claude\",\"repo\":\"/Users/ani/repos/engram\",\"readOnly\":false}"
        _ = try session.apply(SessionEnvelope(id: "pty1", epoch: 1, sequence: 1, body: [
            "Event": ["Output": ["Text": meta]]
        ]))
        XCTAssertEqual(session.repo, "engram")
    }

    func testSpawnCoordinatorPreservesDraftOnTransientDisconnectAndIsolatesPerSessionCancel() async throws {
        let coordinator = SpawnSessionCoordinator(timeout: .seconds(5), promptDelay: .milliseconds(80))
        var delivered: [String] = []
        coordinator.send = { _ in }
        coordinator.canDeliverPrompt = { true }
        coordinator.deliver = { session, _ in
            delivered.append(session.id)
            return true
        }

        func makeReadySession(id: String) throws -> LiveSession {
            var session = LiveSession(id: id, epoch: 1)
            session.tier = "LivePty"
            session.status = "Running"
            _ = try session.apply(SessionEnvelope(id: id, epoch: 1, sequence: 1, body: [
                "Event": ["Output": ["TerminalPatch": [
                    "rev": "1", "base_rev": NSNull(), "cols": 80, "rows": 24,
                    "cursor_row": 0, "cursor_col": 0,
                    "dirty_rows": [["row": 0, "text": "ready"]]
                ]]]
            ]))
            return session
        }

        // 1. Transient disconnect during the 600ms delay preserves the prompt in drafts.
        let op1 = SpawnOperation(agentID: "claude-code", cwd: "/Users/test/repo", repoID: "repo1")
        await coordinator.start(op1, prompt: "keep me")
        coordinator.handle(SpawnResult(commandID: op1.commandHex, ok: true, sessionID: "pty-dc", failure: nil))
        let s1 = try makeReadySession(id: "pty-dc")
        coordinator.observe([s1])
        coordinator.observe([]) // transient disconnect clears live sessions
        try await Task.sleep(for: .milliseconds(130))
        XCTAssertTrue(delivered.isEmpty)
        XCTAssertEqual(coordinator.draft(for: "pty-dc"), "keep me")

        // 2. Canceling session B's first instruction does not cancel session A's delayed prompt.
        let opA = SpawnOperation(agentID: "claude-code", cwd: "/Users/test/a", repoID: "a")
        await coordinator.start(opA, prompt: "prompt A")
        coordinator.handle(SpawnResult(commandID: opA.commandHex, ok: true, sessionID: "pty-a", failure: nil))
        let sA = try makeReadySession(id: "pty-a")
        coordinator.observe([sA])
        _ = coordinator.consumeDestination()

        let opB = SpawnOperation(agentID: "codex", cwd: "/Users/test/b", repoID: "b")
        await coordinator.start(opB, prompt: "prompt B")
        coordinator.handle(SpawnResult(commandID: opB.commandHex, ok: true, sessionID: "pty-b", failure: nil))
        coordinator.cancelCurrentPendingPrompt()
        XCTAssertFalse(coordinator.hasCurrentPendingPrompt)
        XCTAssertTrue(coordinator.hasPendingPrompt)

        try await Task.sleep(for: .milliseconds(130))
        XCTAssertEqual(delivered, ["pty-a"], "canceling B must not cancel A's delayed prompt")
        XCTAssertNil(coordinator.draft(for: "pty-b"))
    }

    func testScrollbackResponseCountIgnoresLiveOutput() {
        var history = TerminalHistory()
        XCTAssertEqual(history.scrollbackResponseCount, 0)
        history.append(TerminalStyledLine(seq: 10, text: "live line", runs: []))
        XCTAssertEqual(history.version, 1)
        XCTAssertEqual(history.scrollbackResponseCount, 0, "live output must not bump scrollbackResponseCount")

        history.merge(TerminalScrollbackPage(lines: [], hasMore: false))
        XCTAssertEqual(history.scrollbackResponseCount, 1)
        XCTAssertTrue(history.exhausted)
    }
}
