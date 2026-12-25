import XCTest
@testable import Edith

final class SurfaceTests: XCTestCase {
    private let sessionID = "surf-session"
    private let epoch: UInt64 = 42

    private func allBlocksWire() -> [WireObject] {
        [
            ["Markdown": ["text": "Updated `SurfaceView.swift` with **all 10 blocks**."]],
            ["Metrics": ["items": [
                ["label": "Files", "value": "3", "tone": "Neutral"],
                ["label": "Added", "value": "+142", "tone": "Success"],
                ["label": "Removed", "value": "−18", "tone": "Danger"]
            ]]],
            ["KeyValue": ["rows": [
                ["key": "Branch", "value": "feat/phase3-visual-surfaces"],
                ["key": "Protocol", "value": "tag 10 · RichMobile"]
            ]]],
            ["Diff": [
                "path": "Sources/Views/SurfaceView.swift",
                "additions": 12,
                "deletions": 2,
                "hunk": "@@ -1,3 +1,4 @@\n-old line\n+new line\n+added line"
            ]],
            ["Choices": [
                "group_id": "rollout",
                "prompt": "How should we proceed?",
                "multi": false,
                "options": [
                    ["id": "ship", "label": "Ship now", "description": "Merge after checks pass"],
                    ["id": "hold", "label": "Hold", "description": NSNull()]
                ]
            ]],
            ["Checklist": [
                "group_id": "verify",
                "items": [
                    ["id": "unit", "label": "Unit tests green", "checked": true],
                    ["id": "snap", "label": "Visual snapshots checked", "checked": false]
                ]
            ]],
            ["Timeline": ["steps": [
                ["label": "Decode tag 10", "detail": "EdithMobileFFI", "status": "Done"],
                ["label": "Render blocks", "detail": "SwiftUI native", "status": "Active"],
                ["label": "Send interact", "detail": NSNull(), "status": "Pending"],
                ["label": "Legacy fallback", "detail": "Skipped", "status": "Failed"]
            ]]],
            ["Code": ["language": "swift", "text": "let ok = true\nprint(ok)"]],
            ["Notice": ["tone": "Warning", "text": "Staging check recommended before release."]],
            ["Progress": ["label": "Build steps", "current": 3, "total": 5]]
        ]
    }

    private func surfaceUpdateEnvelope(
        surfaceID: String = "surf-1",
        rev: Any = "9007199254740995",
        title: String = "Review patch",
        subtitle: Any = "2 files changed",
        kind: String = "DiffReview",
        blocks: [Any]? = nil,
        actions: [WireObject]? = nil,
        timestampMS: Any = 1_700_000_000_500,
        seq: UInt64 = 1
    ) throws -> (frame: Data, envelope: SessionEnvelope) {
        let doc: WireObject = [
            "surface_id": surfaceID,
            "rev": rev,
            "title": title,
            "subtitle": subtitle,
            "kind": kind,
            "blocks": blocks ?? allBlocksWire(),
            "actions": actions ?? [
                ["id": "apply", "label": "Apply", "style": "Primary", "requires_confirm": false],
                ["id": "discard", "label": "Discard", "style": "Destructive", "requires_confirm": true]
            ],
            "timestamp_ms": timestampMS
        ]
        let raw = SessionEnvelope(id: sessionID, epoch: epoch, sequence: seq, body: ["Surface": ["Update": doc]])
        let frame = try raw.encode()
        let decoded = try XCTUnwrap(SessionEnvelope.decode(frame))
        return (frame, decoded)
    }

    func testDecodesAllTenBlocksThroughFFIWithTag10() throws {
        var session = LiveSession(id: sessionID, epoch: epoch)
        let (frame, envelope) = try surfaceUpdateEnvelope(rev: String(UInt64.max - 2), timestampMS: "1700000000500")
        XCTAssertEqual(frame[2], 10, "SurfaceExt wire tag must be 10")
        XCTAssertNil(try session.apply(envelope))
        XCTAssertEqual(session.surfaces.count, 1)

        let doc = session.surfaces[0]
        XCTAssertEqual(doc.surfaceID, "surf-1")
        XCTAssertEqual(doc.rev, UInt64.max - 2)
        XCTAssertEqual(doc.title, "Review patch")
        XCTAssertEqual(doc.subtitle, "2 files changed")
        XCTAssertEqual(doc.kind, .diffReview)
        XCTAssertEqual(doc.timestampMS, 1_700_000_000_500)
        XCTAssertEqual(doc.blocks.count, 10)
        XCTAssertEqual(doc.actions.count, 2)
        XCTAssertEqual(doc.actions[0].style, .primary)
        XCTAssertFalse(doc.actions[0].requiresConfirm)
        XCTAssertEqual(doc.actions[1].style, .destructive)
        XCTAssertTrue(doc.actions[1].requiresConfirm)

        guard case .markdown(let md) = doc.blocks[0] else { return XCTFail("Expected Markdown") }
        XCTAssertTrue(md.contains("all 10 blocks"))

        guard case .metrics(let metrics) = doc.blocks[1] else { return XCTFail("Expected Metrics") }
        XCTAssertEqual(metrics.count, 3)
        XCTAssertEqual(metrics[1].tone, .success)

        guard case .keyValue(let rows) = doc.blocks[2] else { return XCTFail("Expected KeyValue") }
        XCTAssertEqual(rows[0].key, "Branch")

        guard case .diff(let path, let additions, let deletions, let hunk) = doc.blocks[3] else {
            return XCTFail("Expected Diff")
        }
        XCTAssertEqual(path, "Sources/Views/SurfaceView.swift")
        XCTAssertEqual(additions, 12)
        XCTAssertEqual(deletions, 2)
        XCTAssertTrue(hunk.contains("+added line"))

        guard case .choices(let groupID, let prompt, let multi, let options) = doc.blocks[4] else {
            return XCTFail("Expected Choices")
        }
        XCTAssertEqual(groupID, "rollout")
        XCTAssertEqual(prompt, "How should we proceed?")
        XCTAssertFalse(multi)
        XCTAssertEqual(options.map(\.id), ["ship", "hold"])
        XCTAssertNil(options[1].description)

        guard case .checklist(let checkGroup, let items) = doc.blocks[5] else {
            return XCTFail("Expected Checklist")
        }
        XCTAssertEqual(checkGroup, "verify")
        XCTAssertEqual(items.map(\.checked), [true, false])

        guard case .timeline(let steps) = doc.blocks[6] else { return XCTFail("Expected Timeline") }
        XCTAssertEqual(steps.map(\.status), [.done, .active, .pending, .failed])

        guard case .code(let language, let code) = doc.blocks[7] else { return XCTFail("Expected Code") }
        XCTAssertEqual(language, "swift")
        XCTAssertEqual(code, "let ok = true\nprint(ok)")

        guard case .notice(let tone, let text) = doc.blocks[8] else { return XCTFail("Expected Notice") }
        XCTAssertEqual(tone, .warning)
        XCTAssertEqual(text, "Staging check recommended before release.")

        guard case .progress(let label, let current, let total) = doc.blocks[9] else {
            return XCTFail("Expected Progress")
        }
        XCTAssertEqual(label, "Build steps")
        XCTAssertEqual(current, 3)
        XCTAssertEqual(total, 5)

        // Codable round-trip
        let encoded = try JSONEncoder().encode(doc)
        let roundTripped = try JSONDecoder().decode(SurfaceDoc.self, from: encoded)
        XCTAssertEqual(roundTripped, doc)
    }

    func testNumericAndStringIntegersAndUnknownBlockTolerance() throws {
        var session = LiveSession(id: sessionID, epoch: epoch)
        let mixedBlocks: [Any] = [
            ["FutureWidget": ["foo": "bar"]],
            ["Progress": ["label": "Invalid", "current": 6, "total": 5]],
            ["Markdown": ["text": "Kept safely"]],
            "not-an-object",
            ["Notice": ["tone": "Success", "text": "Also kept"]]
        ]
        let doc: WireObject = [
            "surface_id": "tol-1",
            "rev": 7,
            "title": "Mixed",
            "subtitle": NSNull(),
            "kind": "Summary",
            "blocks": mixedBlocks,
            "actions": [],
            "timestamp_ms": 12345
        ]
        let env = SessionEnvelope(id: sessionID, epoch: epoch, sequence: 1, body: ["Surface": ["Update": doc]])
        XCTAssertNil(try session.apply(env))
        XCTAssertEqual(session.surfaces.count, 1)
        XCTAssertEqual(session.surfaces[0].rev, 7)
        XCTAssertNil(session.surfaces[0].subtitle)
        XCTAssertEqual(session.surfaces[0].blocks.count, 2)
        XCTAssertEqual(session.surfaces[0].blocks[0], .markdown(text: "Kept safely"))
        XCTAssertEqual(session.surfaces[0].blocks[1], .notice(tone: .success, text: "Also kept"))
    }

    func testRevisionMonotonicityDismissAndSurfaceCap() throws {
        var session = LiveSession(id: sessionID, epoch: epoch)

        // Insert rev 5
        let (_, rev5) = try surfaceUpdateEnvelope(surfaceID: "s1", rev: 5, title: "v5", seq: 1)
        XCTAssertNil(try session.apply(rev5))
        XCTAssertEqual(session.surfaces.first?.title, "v5")

        // Stale rev 4 is ignored
        let (_, rev4) = try surfaceUpdateEnvelope(surfaceID: "s1", rev: 4, title: "stale", seq: 2)
        XCTAssertNil(try session.apply(rev4))
        XCTAssertEqual(session.surfaces.first?.title, "v5")
        XCTAssertEqual(session.surfaces.first?.rev, 5)

        // Equal rev 5 replaces in place
        let (_, rev5b) = try surfaceUpdateEnvelope(surfaceID: "s1", rev: "5", title: "v5-updated", seq: 3)
        XCTAssertNil(try session.apply(rev5b))
        XCTAssertEqual(session.surfaces.first?.title, "v5-updated")

        // Higher rev 6 replaces in place
        let (_, rev6) = try surfaceUpdateEnvelope(surfaceID: "s1", rev: 6, title: "v6", seq: 4)
        XCTAssertNil(try session.apply(rev6))
        XCTAssertEqual(session.surfaces.count, 1)
        XCTAssertEqual(session.surfaces.first?.title, "v6")

        // Dismiss unknown id is a no-op
        let dismissUnknown = SessionEnvelope(
            id: sessionID, epoch: epoch, sequence: 5,
            body: ["Surface": ["Dismiss": ["surface_id": "missing"]]]
        )
        XCTAssertNil(try session.apply(dismissUnknown))
        XCTAssertEqual(session.surfaces.count, 1)

        // Dismiss known id removes it
        let dismissFrame = try SessionEnvelope(
            id: sessionID, epoch: epoch, sequence: 6,
            body: ["Surface": ["Dismiss": ["surface_id": "s1"]]]
        ).encode()
        XCTAssertEqual(dismissFrame[2], 10)
        XCTAssertNil(try session.apply(try XCTUnwrap(SessionEnvelope.decode(dismissFrame))))
        XCTAssertTrue(session.surfaces.isEmpty)

        // Cap at 16 surfaces per session, evicting oldest timestamp
        for i in 0..<18 {
            let (_, env) = try surfaceUpdateEnvelope(
                surfaceID: "cap-\(i)",
                rev: 1,
                title: "Surface \(i)",
                timestampMS: 1000 + i,
                seq: UInt64(10 + i)
            )
            XCTAssertNil(try session.apply(env))
        }
        XCTAssertEqual(session.surfaces.count, LiveSession.maxSurfaces)
        XCTAssertFalse(session.surfaces.contains { $0.surfaceID == "cap-0" })
        XCTAssertFalse(session.surfaces.contains { $0.surfaceID == "cap-1" })
        XCTAssertTrue(session.surfaces.contains { $0.surfaceID == "cap-17" })
    }

    func testInteractEncodesThroughFFIWithTag10() throws {
        let rev: UInt64 = 9_007_199_254_740_995
        let withNote = SurfaceInteraction(
            commandID: Array(repeating: 0x03, count: 16),
            surfaceID: "diff-review-1",
            rev: rev,
            actionID: "apply",
            selectedIDs: ["ship", "unit"],
            note: "Looks good"
        )
        XCTAssertTrue(withNote.isValid)
        let frame1 = try SessionEnvelope(id: sessionID, epoch: epoch, sequence: 1, body: withNote.wireBody).encode()
        XCTAssertEqual(frame1[2], 10)
        let decoded1 = try XCTUnwrap(SessionEnvelope.decode(frame1))
        let body1 = try XCTUnwrap(decoded1.body as? WireObject)
        let surface1 = try XCTUnwrap(body1["Surface"] as? WireObject)
        let interact1 = try XCTUnwrap(surface1["Interact"] as? WireObject)
        XCTAssertEqual(interact1["surface_id"] as? String, "diff-review-1")
        XCTAssertEqual(interact1["rev"] as? String, String(rev))
        XCTAssertEqual(interact1["action_id"] as? String, "apply")
        XCTAssertEqual(interact1["selected_ids"] as? [String], ["ship", "unit"])
        XCTAssertEqual(interact1["note"] as? String, "Looks good")

        // Nil note must encode cleanly as JSON null (never throw NSInvalidArgumentException).
        let withoutNote = SurfaceInteraction(
            commandID: Array(repeating: 0x07, count: 16),
            surfaceID: "diff-review-1",
            rev: 2,
            actionID: "discard",
            selectedIDs: [],
            note: nil
        )
        let frame2 = try SessionEnvelope(id: sessionID, epoch: epoch, sequence: 2, body: withoutNote.wireBody).encode()
        XCTAssertEqual(frame2[2], 10)
        let decoded2 = try XCTUnwrap(SessionEnvelope.decode(frame2))
        let interact2 = try XCTUnwrap(((decoded2.body as? WireObject)?["Surface"] as? WireObject)?["Interact"] as? WireObject)
        XCTAssertTrue(interact2["note"] is NSNull)
        XCTAssertEqual(interact2["selected_ids"] as? [String], [])

        // Codable round-trip
        let codableBytes = try JSONEncoder().encode(withNote)
        let codableBack = try JSONDecoder().decode(SurfaceInteraction.self, from: codableBytes)
        XCTAssertEqual(codableBack, withNote)
    }

    @MainActor
    func testRelayRoutingAndSteerPermissionEnforcement() throws {
        let (_, updateEnv) = try surfaceUpdateEnvelope(surfaceID: "surf-r1", rev: 3, seq: 1)
        XCTAssertEqual(EdithRelaySession.route(updateEnv), .session)

        let relay = EdithRelaySession()
        let fullHost = CapabilityTests.binding(caps: 31) // includes STEER
        relay.installForTesting(binding: fullHost, state: .connected, sessions: [])
        try relay.ingestSessionForTesting(updateEnv)
        XCTAssertEqual(relay.sessions.count, 1)
        var session = relay.sessions[0]
        session.tier = "LivePty"
        relay.installForTesting(binding: fullHost, state: .connected, sessions: [session])

        let validCmd = EdithRelaySession.Command.surfaceInteract(
            surfaceID: "surf-r1",
            rev: 3,
            actionID: "apply",
            selectedIDs: ["ship"],
            note: nil
        )
        XCTAssertTrue(relay.permits(validCmd, in: session))

        // Mismatched rev denied
        let staleCmd = EdithRelaySession.Command.surfaceInteract(
            surfaceID: "surf-r1",
            rev: 2,
            actionID: "apply",
            selectedIDs: [],
            note: nil
        )
        XCTAssertFalse(relay.permits(staleCmd, in: session))

        // Unknown action denied
        let unknownAction = EdithRelaySession.Command.surfaceInteract(
            surfaceID: "surf-r1",
            rev: 3,
            actionID: "bogus",
            selectedIDs: [],
            note: nil
        )
        XCTAssertFalse(relay.permits(unknownAction, in: session))

        // Missing STEER cap denied
        let viewOnlyHost = CapabilityTests.binding(caps: DeviceCapabilities.view.rawValue)
        relay.installForTesting(binding: viewOnlyHost, state: .connected, sessions: [session])
        XCTAssertFalse(relay.permits(validCmd, in: session))

        // Read-only session denied
        var readOnlySession = session
        readOnlySession.readOnly = true
        relay.installForTesting(binding: fullHost, state: .connected, sessions: [readOnlySession])
        XCTAssertFalse(relay.permits(validCmd, in: readOnlySession))

        // Exited session denied
        var exitedSession = session
        exitedSession.status = "Exited"
        relay.installForTesting(binding: fullHost, state: .connected, sessions: [exitedSession])
        XCTAssertFalse(relay.permits(validCmd, in: exitedSession))
    }

    func testCollectSelectedIDsIsDeterministicAndBounded() {
        let doc = SurfaceDoc(
            surfaceID: "sel-1",
            rev: 1,
            title: "Select",
            kind: .decision,
            blocks: [
                .choices(
                    groupID: "g1",
                    prompt: "Pick",
                    multi: true,
                    options: (0..<10).map { SurfaceChoice(id: "c\($0)", label: "C\($0)", description: nil) }
                ),
                .checklist(
                    groupID: "g2",
                    items: (0..<10).map { SurfaceChecklistItem(id: "k\($0)", label: "K\($0)", checked: true) }
                )
            ],
            timestampMS: 1
        )
        let collected = doc.collectSelectedIDs(
            choices: ["g1": Set(["c9", "c2", "c0"])],
            checked: doc.initialChecklistSelections()
        )
        XCTAssertEqual(collected.count, 13)
        XCTAssertEqual(Array(collected.prefix(3)), ["c0", "c2", "c9"])
    }
}
