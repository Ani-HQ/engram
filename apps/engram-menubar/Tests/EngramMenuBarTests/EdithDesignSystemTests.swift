import AppKit
import SwiftUI
import XCTest
@testable import EngramMenuBar

final class EdithDesignSystemTests: XCTestCase {
    private func relativeLuminance(_ hex: UInt32) -> Double {
        func linear(_ channel: UInt32) -> Double {
            let s = Double(channel) / 255.0
            return s <= 0.03928 ? s / 12.92 : pow((s + 0.055) / 1.055, 2.4)
        }
        let r = linear((hex >> 16) & 255)
        let g = linear((hex >> 8) & 255)
        let b = linear(hex & 255)
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }

    private func contrastRatio(_ a: UInt32, _ b: UInt32) -> Double {
        let l1 = relativeLuminance(a)
        let l2 = relativeLuminance(b)
        return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)
    }

    func testBrandPaletteExactWebParityAndContrast() {
        XCTAssertEqual(EdithBrand.dangerHex.dark, 0xF0AAA5)
        XCTAssertEqual(EdithBrand.hairlineHex.dark, 0x222826)
        XCTAssertEqual(EdithBrand.accentHex.light, 0x0F7A53)
        XCTAssertEqual(EdithBrand.accentInkHex.light, 0xFFFFFF)
        XCTAssertEqual(EdithBrand.accentHex.dark, 0x77D9AD)
        XCTAssertEqual(EdithBrand.accentInkHex.dark, 0x10261B)

        let lightThumbContrast = contrastRatio(EdithBrand.accentInkHex.light, EdithBrand.accentHex.light)
        let darkThumbContrast = contrastRatio(EdithBrand.accentInkHex.dark, EdithBrand.accentHex.dark)
        XCTAssertGreaterThan(lightThumbContrast, 5.3)
        XCTAssertGreaterThan(darkThumbContrast, 9.3)
    }

    func testPixelLoaderPhaseMapsAndStaticFallback() {
        for variant in EdithPixelLoader.Variant.allCases {
            let map = EdithPixelLoader.phaseMap(for: variant)
            XCTAssertEqual(map.count, 9)
            XCTAssertTrue(map.contains { $0 != nil })
        }
        XCTAssertEqual(EdithPixelLoader.phaseMap(for: .dots).compactMap { $0 }.count, 3)
        XCTAssertEqual(EdithPixelLoader.phaseMap(for: .orbit).compactMap { $0 }.count, 8)
        XCTAssertEqual(EdithPixelLoader.phaseMap(for: .drive).compactMap { $0 }.count, 9)

        XCTAssertEqual(EdithPixelLoader.cellOpacity(variant: .dots, phase: nil, step: nil), 0)
        XCTAssertEqual(EdithPixelLoader.cellOpacity(variant: .orbit, phase: nil, step: nil), 0.14)
        XCTAssertEqual(EdithPixelLoader.cellOpacity(variant: .drive, phase: nil, step: 2), 0.78)
    }

    func testMarkdownFormatterStripsEmphasizedItalics() {
        let attributed = MarkdownFormatter.attributed("Use **bold**, *italic*, and `code`.")
        for run in attributed.runs {
            if let intent = run.inlinePresentationIntent {
                XCTAssertFalse(intent.contains(.emphasized), "Italics must be stripped")
            }
        }
        XCTAssertEqual(String(attributed.characters), "Use bold, italic, and code.")
    }

    func testSessionPresenceStateNeverDefaultsMissingToWorking() throws {
        let now = EdithSnapshotRenderer.fixedNow
        let recentMs = Int64(now.timeIntervalSince1970 * 1000) - 30_000
        let staleMs = Int64(now.timeIntervalSince1970 * 1000) - 20 * 60 * 1000

        func decodeSession(_ json: String) throws -> ActiveSessionEntry {
            try JSONDecoder().decode(ActiveSessionEntry.self, from: Data(json.utf8))
        }

        let missing = try decodeSession("""
        {"repoKey":"r","cwd":"/tmp/r","runtime":"cursor","label":"Cursor","lastEvent":"Heartbeat","lastSeenMs":\(recentMs),"recentTools":[]}
        """)
        XCTAssertEqual(missing.presenceState(now: now), .unverified)

        let cloud = try decodeSession("""
        {"repoKey":"cloud::1","cwd":"/cloud","runtime":"chatgpt","label":"ChatGPT","lastEvent":"CloudMcpContact","lastSeenMs":\(recentMs),"recentTools":[]}
        """)
        XCTAssertEqual(cloud.presenceState(now: now), .recentContact)

        let freshWorking = try decodeSession("""
        {"repoKey":"r","cwd":"/tmp/r","runtime":"claude-code","label":"Claude","lastEvent":"PreToolUse","lastSeenMs":\(recentMs),"recentTools":[],"sessionState":"working"}
        """)
        XCTAssertEqual(freshWorking.presenceState(now: now), .working)

        let staleWorking = try decodeSession("""
        {"repoKey":"r","cwd":"/tmp/r","runtime":"claude-code","label":"Claude","lastEvent":"PreToolUse","lastSeenMs":\(staleMs),"recentTools":[],"sessionState":"working"}
        """)
        XCTAssertEqual(staleWorking.presenceState(now: now), .staleWorking)

        let waiting = try decodeSession("""
        {"repoKey":"r","cwd":"/tmp/r","runtime":"codex","label":"Codex","lastEvent":"Stop","lastSeenMs":\(recentMs),"recentTools":[],"sessionState":"waiting"}
        """)
        XCTAssertEqual(waiting.presenceState(now: now), .waiting)

        let blocked = try decodeSession("""
        {"repoKey":"r","cwd":"/tmp/r","runtime":"codex","label":"Codex","lastEvent":"Permission","lastSeenMs":\(recentMs),"recentTools":[],"sessionState":"blocked"}
        """)
        XCTAssertEqual(blocked.presenceState(now: now), .blocked)
    }

    @MainActor
    func testFinalCompartmentRemovalIsBlockedInsteadOfBroadeningToAll() async throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)

        // Removing the only compartment must NOT send ["all"] and must record an inline hint.
        controller.toggleCompartmentScope(
            connectionId: "conn_1",
            tokenName: nil,
            accessMode: "read",
            currentSpheres: ["work"],
            toggling: "work"
        )
        XCTAssertTrue(admin.isEmpty, "Removing final compartment must not silently broaden to all")
        XCTAssertEqual(controller.scopeHints["conn_1"], "Choose another compartment or select All.")

        // Removing one of two compartments is allowed and clears the hint.
        controller.toggleCompartmentScope(
            connectionId: "conn_1",
            tokenName: nil,
            accessMode: "read",
            currentSpheres: ["work", "projects"],
            toggling: "work"
        )
        XCTAssertNil(controller.scopeHints["conn_1"])
        let reply = try admin.take("POST", "/admin/permissions/scope", [
            "connectionId": "conn_1",
            "accessMode": "read",
            "spheres": ["projects"],
        ])
        reply(200, Data(#"{"ok":true}"#.utf8), nil)
    }

    @MainActor
    func testHUDSubmitSteerValidatesEmptyQuestionBeforeDismissing() async throws {
        var replied: [String] = []
        var approved: [String?] = []
        var denied: [String?] = []

        let hud = AlertHUDController(
            pendingPairPermissions: PendingPairPermissions(),
            onApprove: { _, note in approved.append(note) },
            onDeny: { _, note in denied.append(note) },
            onSelectOption: { _, _ in },
            onReply: { _, note in replied.append(note) },
            onJump: { _ in },
            onDismiss: { _ in }
        )

        let question = try JSONDecoder().decode(ApprovalEntry.self, from: Data("""
        {"kind":"question","id":"q1","title":"Pick one","subtitle":"A or B?"}
        """.utf8))
        hud.items = [question]
        hud.draftNotes[question.stableAlertKey] = "   "

        // Empty answer must not dismiss or dispatch.
        hud.submitSteer(for: question, decision: "reply")
        XCTAssertTrue(replied.isEmpty)
        XCTAssertEqual(hud.items.count, 1)

        // Non-empty answer dispatches and dismisses.
        hud.draftNotes[question.stableAlertKey] = "Choose A"
        hud.submitSteer(for: question, decision: "reply")
        XCTAssertEqual(replied, ["Choose A"])
        XCTAssertTrue(hud.items.isEmpty)

        // Explicit approve/deny on permission dispatch cleanly.
        let perm = try JSONDecoder().decode(ApprovalEntry.self, from: Data("""
        {"kind":"permission","id":"p1","title":"Run bash","subtitle":"ls"}
        """.utf8))
        hud.items = [perm]
        hud.draftNotes[perm.stableAlertKey] = "Use --dry-run"
        hud.submitSteer(for: perm, decision: "deny")
        XCTAssertEqual(denied, ["Use --dry-run"])
        XCTAssertTrue(approved.isEmpty)
        XCTAssertTrue(hud.items.isEmpty)
    }

    @MainActor
    func testHTTPSuccessRejectsZeroAndTransportErrors() {
        XCTAssertFalse(DaemonController.isHTTPSuccess(0, error: nil))
        XCTAssertFalse(DaemonController.isHTTPSuccess(200, error: NSError(domain: "test", code: -1)))
        XCTAssertFalse(DaemonController.isHTTPSuccess(400, error: nil))
        XCTAssertTrue(DaemonController.isHTTPSuccess(200, error: nil))
        XCTAssertTrue(DaemonController.isHTTPSuccess(204, error: nil))
    }

    func testQuotaResetSummaryUsesInjectedClock() throws {
        let win = try JSONDecoder().decode(AgentQuotaWindow.self, from: Data("""
        {"id":"five_hour","label":"5h","usedPercent":35.5,"remainingPercent":64.5,"resetsAt":"2026-12-18T07:14:00Z","expired":false}
        """.utf8))
        XCTAssertEqual(win.resetSummary(now: EdithSnapshotRenderer.fixedNow), "Resets in 2h 14m")
    }
}
