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

        // M-7: Light-mode accent text on raised and opaque white-blended accent tint must meet WCAG AA (>= 4.5:1).
        XCTAssertEqual(EdithBrand.accentTextHex.light, 0x0C6B48)
        XCTAssertEqual(EdithBrand.accentTintHex.light, 0xE9F3F0)
        XCTAssertEqual(EdithBrand.accentTintHex.lightAlpha, 1)
        let accentTextOnRaised = contrastRatio(EdithBrand.accentTextHex.light, EdithBrand.raisedHex.light)
        let accentTextOnTint = contrastRatio(EdithBrand.accentTextHex.light, EdithBrand.accentTintHex.light)
        let primaryAccentOnOpaqueTint = contrastRatio(EdithBrand.accentHex.light, EdithBrand.accentTintHex.light)
        let darkAccentTextOnRaised = contrastRatio(EdithBrand.accentTextHex.dark, EdithBrand.raisedHex.dark)
        XCTAssertGreaterThanOrEqual(accentTextOnRaised, 4.5)
        XCTAssertGreaterThanOrEqual(accentTextOnTint, 4.5)
        XCTAssertGreaterThanOrEqual(primaryAccentOnOpaqueTint, 4.5)
        XCTAssertGreaterThanOrEqual(darkAccentTextOnRaised, 4.5)

        // M-8: Full-opacity primary and danger approval option text meets WCAG AA.
        let dangerOnLightSurface = contrastRatio(EdithBrand.dangerHex.light, EdithBrand.surfaceHex.light)
        XCTAssertGreaterThanOrEqual(dangerOnLightSurface, 4.5)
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
        XCTAssertEqual(controller.scopeHints["conn_1"], "Choose another space or select All.")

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

        // Non-empty answer marks pending and dispatches without prematurely dismissing (M-5).
        hud.draftNotes[question.stableAlertKey] = "Choose A"
        hud.submitSteer(for: question, decision: "reply")
        XCTAssertEqual(replied, ["Choose A"])
        XCTAssertEqual(hud.items.count, 1)
        XCTAssertTrue(hud.pendingAlertKeys.contains(question.stableAlertKey))

        // Duplicate submit while pending is ignored.
        hud.submitSteer(for: question, decision: "reply")
        XCTAssertEqual(replied, ["Choose A"])

        // Dismiss runs only after confirmation.
        hud.dismiss(alertKey: question.stableAlertKey)
        XCTAssertTrue(hud.items.isEmpty)
        XCTAssertFalse(hud.pendingAlertKeys.contains(question.stableAlertKey))

        // Explicit approve/deny on permission stays pending until confirmed or restored on error.
        let perm = try JSONDecoder().decode(ApprovalEntry.self, from: Data("""
        {"kind":"permission","id":"p1","title":"Run bash","subtitle":"ls"}
        """.utf8))
        hud.items = [perm]
        hud.draftNotes[perm.stableAlertKey] = "Use --dry-run"
        hud.submitSteer(for: perm, decision: "deny")
        XCTAssertEqual(denied, ["Use --dry-run"])
        XCTAssertTrue(approved.isEmpty)
        XCTAssertEqual(hud.items.count, 1)
        XCTAssertTrue(hud.pendingAlertKeys.contains(perm.stableAlertKey))

        hud.restore(item: perm, alertKey: perm.stableAlertKey, error: "Could not apply decision (HTTP 0).")
        XCTAssertFalse(hud.pendingAlertKeys.contains(perm.stableAlertKey))
        XCTAssertEqual(hud.alertErrors[perm.stableAlertKey], "Could not apply decision (HTTP 0).")
        XCTAssertEqual(hud.items.count, 1)
        XCTAssertFalse(hud.hasVisiblePanelForTesting, "Unit tests must never materialize a floating NSPanel on the user's desktop.")
    }

    @MainActor
    func testScopeSaveErrorIsSeparateFromHintAndRetriesOriginalPayload() async throws {
        // M-1: Failed permission save stores original mode/spheres in scopeSaveErrors, never scopeHints.
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)

        controller.updateScope(connectionId: "conn_1", tokenName: "tok_a", accessMode: "read", spheres: ["work"])
        XCTAssertTrue(controller.savingScopeConnectionIds.contains("conn_1"))
        let firstReply = try admin.take("POST", "/admin/permissions/scope", [
            "connectionId": "conn_1",
            "tokenName": "tok_a",
            "accessMode": "read",
            "spheres": ["work"],
        ])
        firstReply(0, nil, nil)

        XCTAssertFalse(controller.savingScopeConnectionIds.contains("conn_1"))
        XCTAssertNil(controller.scopeHints["conn_1"])
        let savedError = try XCTUnwrap(controller.scopeSaveErrors["conn_1"])
        XCTAssertEqual(savedError.accessMode, "read")
        XCTAssertEqual(savedError.spheres, ["work"])
        XCTAssertEqual(savedError.tokenName, "tok_a")
        XCTAssertEqual(controller.actionFeedback?.tone, .danger)

        // Retry resends the exact original restriction, never ["all"].
        controller.retryScopeSave(connectionId: "conn_1")
        XCTAssertTrue(controller.savingScopeConnectionIds.contains("conn_1"))
        XCTAssertNil(controller.scopeSaveErrors["conn_1"])
        let retryReply = try admin.take("POST", "/admin/permissions/scope", [
            "connectionId": "conn_1",
            "tokenName": "tok_a",
            "accessMode": "read",
            "spheres": ["work"],
        ])
        retryReply(200, Data(#"{"ok":true}"#.utf8), nil)
        XCTAssertTrue(controller.savingScopeConnectionIds.contains("conn_1"))
        XCTAssertNil(controller.scopeSaveErrors["conn_1"])
        XCTAssertEqual(controller.actionFeedback?.message, "Permissions updated")
        let overviewReply = try admin.take("GET", "/admin/overview")
        overviewReply(500, nil, nil)
        try await Task.sleep(nanoseconds: 20_000_000)
        XCTAssertFalse(controller.savingScopeConnectionIds.contains("conn_1"))
    }

    @MainActor
    func testScopeSaveGuardBlocksConcurrentTogglesPerConnection() async throws {
        // M-2: While a save for conn_1 is in-flight, rapid toggles on conn_1 are ignored; conn_2 remains independent.
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)

        controller.toggleCompartmentScope(
            connectionId: "conn_1",
            tokenName: nil,
            accessMode: "read_write",
            currentSpheres: ["work", "projects", "personal"],
            toggling: "work"
        )
        let conn1Reply = try admin.take("POST", "/admin/permissions/scope", [
            "connectionId": "conn_1",
            "accessMode": "read_write",
            "spheres": ["projects", "personal"],
        ])

        // Rapid second toggle and mode change on conn_1 must be dropped while in-flight.
        controller.toggleCompartmentScope(
            connectionId: "conn_1",
            tokenName: nil,
            accessMode: "read_write",
            currentSpheres: ["work", "projects", "personal"],
            toggling: "projects"
        )
        controller.updateScope(
            connectionId: "conn_1",
            tokenName: nil,
            accessMode: "read",
            spheres: ["projects", "personal"]
        )
        XCTAssertTrue(admin.isEmpty, "Concurrent toggles on the same connection must be blocked while saving")

        // A different connection can still save independently.
        controller.updateScope(
            connectionId: "conn_2",
            tokenName: nil,
            accessMode: "read",
            spheres: ["clients"]
        )
        let conn2Reply = try admin.take("POST", "/admin/permissions/scope", [
            "connectionId": "conn_2",
            "accessMode": "read",
            "spheres": ["clients"],
        ])
        XCTAssertEqual(controller.savingScopeConnectionIds, ["conn_1", "conn_2"])

        conn1Reply(200, Data(#"{"ok":true}"#.utf8), nil)
        // M-2: conn_1 stays locked until its forced overview refresh completes.
        XCTAssertEqual(controller.savingScopeConnectionIds, ["conn_1", "conn_2"])
        let ov1 = try admin.take("GET", "/admin/overview")
        // Toggling conn_1 while forced refresh is still pending must stay blocked.
        controller.toggleCompartmentScope(
            connectionId: "conn_1",
            tokenName: nil,
            accessMode: "read_write",
            currentSpheres: ["work", "projects", "personal"],
            toggling: "projects"
        )
        XCTAssertTrue(admin.isEmpty)

        ov1(500, nil, nil)
        await Task.yield()
        try await Task.sleep(nanoseconds: 20_000_000)
        XCTAssertEqual(controller.savingScopeConnectionIds, ["conn_2"])

        conn2Reply(200, Data(#"{"ok":true}"#.utf8), nil)
        XCTAssertEqual(controller.savingScopeConnectionIds, ["conn_2"])
        let ov2 = try admin.take("GET", "/admin/overview")
        ov2(500, nil, nil)
        try await Task.sleep(nanoseconds: 20_000_000)
        XCTAssertTrue(controller.savingScopeConnectionIds.isEmpty)
        XCTAssertTrue(admin.isEmpty)
    }

    @MainActor
    func testScopeSaveForcedRefreshIgnoresStalePollAndUnlocksAfterFreshOverview() async throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)

        // Start a periodic poll that will return stale pre-save data later.
        controller.refreshOverview()
        let stalePoll = try admin.take("GET", "/admin/overview")

        // Save updated scope for conn_1 (removing "work").
        controller.updateScope(
            connectionId: "conn_1",
            tokenName: nil,
            accessMode: "read_write",
            spheres: ["projects", "personal"]
        )
        let saveReply = try admin.take("POST", "/admin/permissions/scope", [
            "connectionId": "conn_1",
            "accessMode": "read_write",
            "spheres": ["projects", "personal"],
        ])
        saveReply(200, Data(#"{"ok":true}"#.utf8), nil)

        // Must force a fresh GET /admin/overview even though stalePoll is still in flight.
        XCTAssertEqual(controller.savingScopeConnectionIds, ["conn_1"])
        let forcedRefresh = try admin.take("GET", "/admin/overview")

        let staleOverview = Data("""
        {
          "ok": true,
          "daemon": {
            "version": "1.0.0", "pid": 1, "backend": "cloud",
            "cloudConfigured": true, "companionLinked": true,
            "cacheEntries": 0, "walPending": 0, "walFailed": 0, "catalogVersion": 1
          },
          "workspace": {"id": 1, "name": "Stale Snapshot"}
        }
        """.utf8)
        stalePoll(200, staleOverview, nil)
        try await Task.sleep(nanoseconds: 20_000_000)

        // Stale poll must NOT unlock the editor or overwrite overview.
        XCTAssertEqual(controller.savingScopeConnectionIds, ["conn_1"])
        XCTAssertNil(controller.overview)

        // Toggling again while waiting for forcedRefresh is still blocked.
        controller.toggleCompartmentScope(
            connectionId: "conn_1",
            tokenName: nil,
            accessMode: "read_write",
            currentSpheres: ["work", "projects", "personal"],
            toggling: "projects"
        )
        XCTAssertTrue(admin.isEmpty)

        let freshOverview = Data("""
        {
          "ok": true,
          "daemon": {
            "version": "1.0.0", "pid": 1, "backend": "cloud",
            "cloudConfigured": true, "companionLinked": true,
            "cacheEntries": 0, "walPending": 0, "walFailed": 0, "catalogVersion": 1
          },
          "workspace": {"id": 1, "name": "Fresh Snapshot"}
        }
        """.utf8)
        forcedRefresh(200, freshOverview, nil)
        try await Task.sleep(nanoseconds: 20_000_000)

        XCTAssertEqual(controller.overview?.workspace?.name, "Fresh Snapshot")
        XCTAssertTrue(controller.savingScopeConnectionIds.isEmpty)
        XCTAssertEqual(controller.actionFeedback?.tone, .accent)
        XCTAssertEqual(controller.actionFeedback?.message, "Permissions updated")
    }

    @MainActor
    func testSaveCompiledRuleRoutesSuccessThroughActionFeedback() async throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)
        controller.ruleInput = "Never let Cursor read personal notes"
        controller.previewRule()
        let compileReply = try admin.take("POST", "/admin/policies/compile", [
            "nl": "Never let Cursor read personal notes",
        ])
        compileReply(200, Data("""
        {
          "ok": true,
          "backTranslation": "Block Cursor from personal.",
          "ir": {
            "subject": {"type": "harness", "value": "cursor"},
            "effect": "deny",
            "target": {"sphere": "personal"},
            "operations": ["read"]
          },
          "toggles": {
            "read": true, "write": false, "export": false,
            "autoCapture": false, "share": false
          }
        }
        """.utf8), nil)
        try await Task.sleep(nanoseconds: 20_000_000)
        XCTAssertNotNil(controller.compiledRule)

        controller.saveCompiledRule()
        let saveReply = try admin.take("POST", "/admin/policies/save", [
            "sourceNl": "Never let Cursor read personal notes",
            "ir": [
                "subject": ["type": "harness", "value": "cursor"],
                "effect": "deny",
                "target": ["sphere": "personal"],
                "operations": ["read"],
            ],
            "toggles": [
                "read": true, "write": false, "export": false,
                "autoCapture": false, "share": false,
            ],
            "backTranslation": "Block Cursor from personal.",
            "confirmed": true,
            "enabled": true,
        ])
        saveReply(200, Data(#"{"ok":true}"#.utf8), nil)
        try await Task.sleep(nanoseconds: 20_000_000)

        XCTAssertEqual(controller.actionFeedback?.tone, .accent)
        XCTAssertEqual(controller.actionFeedback?.message, "Privacy rule enabled")
        XCTAssertNil(controller.compiledRule)
        XCTAssertEqual(controller.ruleInput, "")
        let ovReply = try admin.take("GET", "/admin/overview")
        ovReply(200, Data("""
        {
          "ok": true,
          "daemon": {
            "version": "1.0.0", "pid": 1, "backend": "cloud",
            "cloudConfigured": true, "companionLinked": true,
            "cacheEntries": 0, "walPending": 0, "walFailed": 0, "catalogVersion": 1
          },
          "workspace": {"id": 1, "name": "Edith Studio"}
        }
        """.utf8), nil)
        try await Task.sleep(nanoseconds: 20_000_000)
        XCTAssertEqual(controller.lastMessage, "Edith Studio · Linked")
        XCTAssertEqual(controller.actionFeedback?.message, "Privacy rule enabled")
    }

    @MainActor
    func testQuickDelegateGuardsKeyboardGrantAndDuplicateLaunches() async throws {
        // M-3: Return key must NOT grant a sphere; launchQuickDelegate checks !isLaunchingHandoff and valid target.
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)

        let ov = try JSONDecoder().decode(AdminOverview.self, from: Data("""
        {
          "ok": true,
          "daemon": {
            "version": "1.0.0", "pid": 1, "backend": "cloud",
            "cloudConfigured": true, "companionLinked": true,
            "cacheEntries": 0, "walPending": 0, "walFailed": 0, "catalogVersion": 1
          },
          "localAgents": [
            {
              "harness": "cursor", "label": "Cursor", "category": "ide", "configPath": "/tmp/cursor.json",
              "installed": true, "connected": true,
              "connectionMode": "hub", "connectionId": "conn_c", "accessMode": "read_write",
              "spheres": ["work"], "canManageScope": true, "launchMode": "desktop_app",
              "promptAutoInjected": false, "iconSymbol": "terminal"
            }
          ]
        }
        """.utf8))

        controller.delegatePrompt = "Audit personal notes"
        controller.delegateSphere = "personal"
        controller.delegateTargetId = "local:cursor"

        // Keyboard Return when needsGrant == true must be blocked.
        controller.launchQuickDelegate(ov: ov, viaKeyboard: true)
        XCTAssertTrue(admin.isEmpty, "Return key must not auto-grant access")
        XCTAssertFalse(controller.isLaunchingHandoff)

        // Switching to a cleared sphere allows keyboard submit once; second submit while in-flight is blocked.
        controller.delegateSphere = "work"
        controller.launchQuickDelegate(ov: ov, viaKeyboard: true)
        XCTAssertTrue(controller.isLaunchingHandoff)
        let launchReply = try admin.take("POST", "/admin/handoffs/launch", [
            "sphere": "work",
            "grantSphere": false,
            "objective": "Audit personal notes",
            "targetHarness": "cursor",
            "targetLabel": "Cursor",
            "connectionId": "conn_c",
        ])

        controller.launchQuickDelegate(ov: ov, viaKeyboard: false)
        XCTAssertTrue(admin.isEmpty, "Duplicate launch while in-flight must be blocked")

        launchReply(200, Data(#"{"ok":true,"status":"draining","message":"Queued","prompt":"","cwd":"/tmp/work","displayCwd":"~/work","launchMethod":"clipboard_only","promptAutoInjected":false,"copiedToClipboard":false}"#.utf8), nil)
        XCTAssertFalse(controller.isLaunchingHandoff)
        XCTAssertEqual(controller.actionFeedback?.message, "Queued")
        _ = try admin.take("GET", "/admin/overview")

        // No connected targets must not dispatch a launch.
        let emptyOv = try JSONDecoder().decode(AdminOverview.self, from: Data("""
        {
          "ok": true,
          "daemon": {
            "version": "1.0.0", "pid": 1, "backend": "cloud",
            "cloudConfigured": true, "companionLinked": true,
            "cacheEntries": 0, "walPending": 0, "walFailed": 0, "catalogVersion": 1
          },
          "localAgents": []
        }
        """.utf8))
        controller.delegatePrompt = "Do work"
        controller.launchQuickDelegate(ov: emptyOv, viaKeyboard: false)
        XCTAssertTrue(admin.isEmpty)
        XCTAssertFalse(controller.isLaunchingHandoff)
    }

    @MainActor
    func testActionFeedbackSurvivesOverviewRefresh() async throws {
        // M-4: Failed decision error stays in actionFeedback after a successful overview refresh updates lastMessage.
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)
        let item = try JSONDecoder().decode(ApprovalEntry.self, from: Data("""
        {"kind":"permission","id":"p1","title":"Run rm","subtitle":"rm -rf tmp"}
        """.utf8))

        controller.resolveApproval(item, decision: "deny")
        try admin.take("POST", "/admin/approvals/resolve", [
            "kind": "permission",
            "id": "p1",
            "decision": "deny",
        ])(0, nil, nil)

        XCTAssertEqual(controller.actionFeedback?.tone, .danger)
        XCTAssertEqual(controller.actionFeedback?.message, "Could not apply decision (HTTP 0).")

        let overviewReply = try admin.take("GET", "/admin/overview")
        overviewReply(200, Data("""
        {
          "ok": true,
          "daemon": {
            "version": "1.0.0", "pid": 1, "backend": "cloud",
            "cloudConfigured": true, "companionLinked": true,
            "cacheEntries": 0, "walPending": 0, "walFailed": 0, "catalogVersion": 1
          },
          "workspace": {"id": 1, "name": "Edith Studio"}
        }
        """.utf8), nil)

        // Overview refresh may overwrite lastMessage (which is asynchronous via Task), but actionFeedback stays intact.
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(controller.lastMessage, "Edith Studio · Linked")
        XCTAssertEqual(controller.actionFeedback?.tone, .danger)
        XCTAssertEqual(controller.actionFeedback?.message, "Could not apply decision (HTTP 0).")
    }

    @MainActor
    func testResolveApprovalAndHUDRestoreOnFailure() async throws {
        // M-5: HUD stays open while resolving and restores with inline error on HTTP 0.
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)
        let hud = AlertHUDController(
            pendingPairPermissions: PendingPairPermissions(),
            onApprove: { _, _ in }, onDeny: { _, _ in }, onSelectOption: { _, _ in },
            onReply: { _, _ in }, onJump: { _ in }, onDismiss: { _ in }
        )
        controller.attachHUDControllerForTesting(hud)

        let item = try JSONDecoder().decode(ApprovalEntry.self, from: Data("""
        {"kind":"permission","id":"p_hud","title":"Push branch","subtitle":"git push"}
        """.utf8))
        hud.items = [item]

        controller.resolveApproval(item, decision: "approve")
        XCTAssertEqual(hud.items.count, 1)
        XCTAssertTrue(hud.pendingAlertKeys.contains(item.stableAlertKey))

        try admin.take("POST", "/admin/approvals/resolve", [
            "kind": "permission",
            "id": "p_hud",
            "decision": "approve",
        ])(0, nil, nil)
        XCTAssertEqual(hud.items.count, 1)
        XCTAssertFalse(hud.pendingAlertKeys.contains(item.stableAlertKey))
        XCTAssertEqual(hud.alertErrors[item.stableAlertKey], "Could not apply decision (HTTP 0).")
        let ovReply = try admin.take("GET", "/admin/overview")
        ovReply(500, nil, nil)
        try await Task.sleep(nanoseconds: 20_000_000)

        // Second attempt succeeds and dismisses the HUD card.
        controller.resolveApproval(item, decision: "approve")
        XCTAssertTrue(hud.pendingAlertKeys.contains(item.stableAlertKey))
        try admin.take("POST", "/admin/approvals/resolve", [
            "kind": "permission",
            "id": "p_hud",
            "decision": "approve",
        ])(200, Data(#"{"ok":true}"#.utf8), nil)
        XCTAssertTrue(hud.items.isEmpty)
        XCTAssertFalse(hud.pendingAlertKeys.contains(item.stableAlertKey))
        _ = try admin.take("GET", "/admin/overview")
    }

    @MainActor
    func testBusySetsIsolateConcurrentApprovalsSessionsAndAgents() async throws {
        // M-6: Acting on B must not unlock A while A is still in-flight.
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)

        // Approvals
        let a = try JSONDecoder().decode(ApprovalEntry.self, from: Data("""
        {"kind":"permission","id":"a","title":"A","subtitle":"cmd a"}
        """.utf8))
        let b = try JSONDecoder().decode(ApprovalEntry.self, from: Data("""
        {"kind":"permission","id":"b","title":"B","subtitle":"cmd b"}
        """.utf8))
        controller.resolveApproval(a, decision: "approve")
        let replyA = try admin.take("POST", "/admin/approvals/resolve", [
            "kind": "permission", "id": "a", "decision": "approve",
        ])
        controller.resolveApproval(b, decision: "deny")
        let replyB = try admin.take("POST", "/admin/approvals/resolve", [
            "kind": "permission", "id": "b", "decision": "deny",
        ])
        XCTAssertEqual(controller.busyApprovalIds, [a.id, b.id])
        replyB(200, Data(#"{"ok":true}"#.utf8), nil)
        XCTAssertEqual(controller.busyApprovalIds, [a.id])
        let ovA = try admin.take("GET", "/admin/overview")
        ovA(500, nil, nil)
        replyA(200, Data(#"{"ok":true}"#.utf8), nil)
        XCTAssertTrue(controller.busyApprovalIds.isEmpty)
        try await Task.sleep(nanoseconds: 20_000_000)

        // Sessions
        let s1 = try JSONDecoder().decode(ActiveSessionEntry.self, from: Data("""
        {"repoKey":"r1","cwd":"/tmp/r1","runtime":"cursor","label":"Cursor","lastEvent":"Stop","lastSeenMs":1000,"recentTools":[]}
        """.utf8))
        let s2 = try JSONDecoder().decode(ActiveSessionEntry.self, from: Data("""
        {"repoKey":"r2","cwd":"/tmp/r2","runtime":"codex","label":"Codex","lastEvent":"Stop","lastSeenMs":1000,"recentTools":[]}
        """.utf8))
        controller.sessionSteerNotes[s1.id] = "First note"
        controller.sessionSteerNotes[s2.id] = "Second note"
        controller.steerActiveSession(s1)
        let steerReply1 = try admin.take("POST", "/admin/sessions/steer", [
            "runtime": "cursor", "repoKey": "r1", "project": "r1", "note": "First note", "rememberRule": false,
        ])
        controller.steerActiveSession(s2)
        let steerReply2 = try admin.take("POST", "/admin/sessions/steer", [
            "runtime": "codex", "repoKey": "r2", "project": "r2", "note": "Second note", "rememberRule": false,
        ])
        XCTAssertEqual(controller.busySessionSteerIds, [s1.id, s2.id])
        steerReply1(200, Data(#"{"ok":true}"#.utf8), nil)
        XCTAssertEqual(controller.busySessionSteerIds, [s2.id])
        let ovS = try admin.take("GET", "/admin/overview")
        ovS(500, nil, nil)
        steerReply2(200, Data(#"{"ok":true}"#.utf8), nil)
        XCTAssertTrue(controller.busySessionSteerIds.isEmpty)
        try await Task.sleep(nanoseconds: 20_000_000)

        // Agents
        controller.connectAgent("cursor")
        let agentReply1 = try admin.take("POST", "/admin/agents/connect", ["harness": "cursor"])
        controller.disconnectAgent("codex")
        let agentReply2 = try admin.take("POST", "/admin/agents/disconnect", ["harness": "codex", "revokeToken": true])
        XCTAssertEqual(controller.busyHarnesses, ["cursor", "codex"])
        agentReply2(200, Data(#"{"ok":true}"#.utf8), nil)
        XCTAssertEqual(controller.busyHarnesses, ["cursor"])
        let ovAg = try admin.take("GET", "/admin/overview")
        ovAg(500, nil, nil)
        agentReply1(200, Data(#"{"ok":true}"#.utf8), nil)
        XCTAssertTrue(controller.busyHarnesses.isEmpty)
    }

    @MainActor
    func testRemoteActionErrorsDrainGuardAndUnlinkFeedback() async throws {
        // M-10, M-12, M-13
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)

        // M-10: pair failure sets action-specific title and retry resends pair request.
        controller.startRemotePairing()
        try admin.take("POST", "/admin/remote/pair", [:])(500, Data(#"{"error":"gateway_down"}"#.utf8), nil)
        XCTAssertEqual(controller.remoteActionError?.title, "Couldn’t start pairing")
        controller.retryRemoteAction()
        try admin.take("POST", "/admin/remote/pair", [:])(200, Data(#"{"ok":true}"#.utf8), nil)
        XCTAssertNil(controller.remoteActionError)
        _ = try admin.take("GET", "/admin/remote/status")

        // M-12: forceLaunchDrain guards double-click by drain ID.
        controller.forceLaunchDrain("drain_1")
        XCTAssertEqual(controller.busyDrainIds, ["drain_1"])
        let drainReply = try admin.take("POST", "/admin/handoffs/drain/force", ["drainId": "drain_1"])
        controller.forceLaunchDrain("drain_1")
        XCTAssertTrue(admin.isEmpty)
        drainReply(500, nil, nil)
        XCTAssertTrue(controller.busyDrainIds.isEmpty)
        let ovDrain = try admin.take("GET", "/admin/overview")
        ovDrain(500, nil, nil)
        try await Task.sleep(nanoseconds: 20_000_000)

        // M-13: unlinkMac checks response and surfaces error on failure.
        controller.unlinkMac()
        try admin.take("POST", "/admin/auth/unlink", [:])(500, nil, nil)
        XCTAssertEqual(controller.actionFeedback?.tone, .danger)
        XCTAssertEqual(controller.actionFeedback?.message, "Could not unlink Mac (HTTP 500)")
        _ = try admin.take("GET", "/admin/overview")
    }

    @MainActor
    func testConfirmRemotePairing409SetsVisibleRemoteActionError() async throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)
        let pending = Data("""
        {"relayUrl":"","hasCredentials":true,"devices":[],"pendingDevice":{"id":"a","label":"Phone"},
         "activeOffer":{"offerId":"offer","pairingCode":"code","hostId":"mac","relayUrl":"","expiresAt":"later"}}
        """.utf8)
        controller.refreshRemoteStatus()
        try admin.take("GET", "/admin/remote/status")(200, pending, nil)

        controller.confirmRemotePairing()
        try admin.take("POST", "/admin/remote/confirm", ["capsMask": 7])(
            409,
            Data(#"{"error":"offer_not_redeemed"}"#.utf8),
            nil
        )

        XCTAssertEqual(controller.remoteActionError?.action, .pair)
        XCTAssertEqual(controller.remoteActionError?.title, "Couldn’t confirm pairing")
        XCTAssertEqual(controller.remoteActionError?.message, RemoteCapabilities.friendlyErrorMessage(for: "offer_not_redeemed"))
        XCTAssertNil(controller.remoteStatus?.pendingDevice)
        XCTAssertNil(controller.pendingPairPermissions.deviceID)
        _ = try admin.take("GET", "/admin/remote/status")

        controller.retryRemoteAction()
        _ = try admin.take("POST", "/admin/remote/pair", [:])
    }

    @MainActor
    func testPendingScopeOverrideSurvivesStaleOverviewAndClearsOnMatch() async throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)

        // Save removing "work" from ["work", "projects"] -> ["projects"] with mode "read".
        controller.toggleCompartmentScope(
            connectionId: "conn_ov",
            tokenName: nil,
            accessMode: "read",
            currentSpheres: ["work", "projects"],
            toggling: "work"
        )
        try admin.take("POST", "/admin/permissions/scope", [
            "connectionId": "conn_ov",
            "accessMode": "read",
            "spheres": ["projects"],
        ])(200, Data(#"{"ok":true}"#.utf8), nil)

        // Override is recorded immediately before forced overview returns.
        XCTAssertEqual(controller.effectiveScope(connectionId: "conn_ov", accessMode: "read_write", spheres: ["work", "projects"]).accessMode, "read")
        XCTAssertEqual(controller.effectiveScope(connectionId: "conn_ov", accessMode: "read_write", spheres: ["work", "projects"]).spheres, ["projects"])

        // Forced overview returns stale cached pre-save scope from engramd.
        let staleJSON = Data("""
        {
          "ok": true,
          "daemon": {
            "version": "1.0.0", "pid": 1, "backend": "cloud",
            "cloudConfigured": true, "companionLinked": true,
            "cacheEntries": 0, "walPending": 0, "walFailed": 0, "catalogVersion": 1
          },
          "workspace": {"id": 1, "name": "Edith"},
          "localAgents": [{
            "harness": "cursor", "label": "Cursor", "category": "ide", "iconSymbol": "cpu", "configPath": "/tmp/c",
            "installed": true, "connected": true, "connectionMode": "hub",
            "connectionId": "conn_ov", "accessMode": "read_write", "spheres": ["work", "projects"],
            "canManageScope": true, "launchMode": "direct", "promptAutoInjected": false
          }]
        }
        """.utf8)
        try admin.take("GET", "/admin/overview")(200, staleJSON, nil)
        try await Task.sleep(nanoseconds: 25_000_000)

        // Override must stay active so a follow-up toggle uses the confirmed scope instead of re-granting "work".
        XCTAssertEqual(controller.overview?.localAgents.count, 1)
        XCTAssertNotNil(controller.pendingScopeOverrides["conn_ov"])
        let effAfterStale = controller.effectiveScope(connectionId: "conn_ov", accessMode: "read_write", spheres: ["work", "projects"])
        XCTAssertEqual(effAfterStale.accessMode, "read")
        XCTAssertEqual(effAfterStale.spheres, ["projects"])

        // Failed forced refresh keeps the override intact.
        controller.toggleCompartmentScope(
            connectionId: "conn_ov",
            tokenName: nil,
            accessMode: "read_write",
            currentSpheres: ["work", "projects"],
            toggling: "personal"
        )
        try admin.take("POST", "/admin/permissions/scope", [
            "connectionId": "conn_ov",
            "accessMode": "read",
            "spheres": ["projects", "personal"],
        ])(200, Data(#"{"ok":true}"#.utf8), nil)
        try admin.take("GET", "/admin/overview")(0, nil, nil)
        try await Task.sleep(nanoseconds: 25_000_000)
        XCTAssertEqual(controller.pendingScopeOverrides["conn_ov"]?.spheres, ["projects", "personal"])

        // Matching overview clears the override.
        controller.refreshOverview(force: true)
        let matchingJSON = Data("""
        {
          "ok": true,
          "daemon": {
            "version": "1.0.0", "pid": 1, "backend": "cloud",
            "cloudConfigured": true, "companionLinked": true,
            "cacheEntries": 0, "walPending": 0, "walFailed": 0, "catalogVersion": 1
          },
          "workspace": {"id": 1, "name": "Edith"},
          "localAgents": [{
            "harness": "cursor", "label": "Cursor", "category": "ide", "iconSymbol": "cpu", "configPath": "/tmp/c",
            "installed": true, "connected": true, "connectionMode": "hub",
            "connectionId": "conn_ov", "accessMode": "read", "spheres": ["personal", "projects"],
            "canManageScope": true, "launchMode": "direct", "promptAutoInjected": false
          }]
        }
        """.utf8)
        try admin.take("GET", "/admin/overview")(200, matchingJSON, nil)
        try await Task.sleep(nanoseconds: 25_000_000)
        XCTAssertEqual(controller.overview?.localAgents.first?.spheres, ["personal", "projects"])
        XCTAssertNil(controller.pendingScopeOverrides["conn_ov"])
    }

    @MainActor
    func testNotificationAddFailureStillMarksPresentedHUDAlertSeen() {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)
        let denied = NSError(domain: "UNErrorDomain", code: 1, userInfo: [NSLocalizedDescriptionKey: "Notifications not allowed"])

        controller.handleNotificationAddResult(key: "hud-alert", presentedHUD: true, error: denied)
        XCTAssertTrue(controller.seenRemoteAlertKeys.contains("hud-alert"))
        XCTAssertFalse(controller.activeNotifiedKeys.contains("hud-alert"))

        controller.handleNotificationAddResult(key: "system-only-fail", presentedHUD: false, error: denied)
        XCTAssertFalse(controller.seenRemoteAlertKeys.contains("system-only-fail"))
        XCTAssertFalse(controller.activeNotifiedKeys.contains("system-only-fail"))

        controller.handleNotificationAddResult(key: "system-only-ok", presentedHUD: false, error: nil)
        XCTAssertTrue(controller.seenRemoteAlertKeys.contains("system-only-ok"))
        XCTAssertTrue(controller.activeNotifiedKeys.contains("system-only-ok"))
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

        let full = try JSONDecoder().decode(AgentQuotaWindow.self, from: Data("""
        {"id":"weekly","label":"Weekly","usedPercent":0,"remainingPercent":100,"expired":false}
        """.utf8))
        XCTAssertEqual(full.resetSummary(now: EdithSnapshotRenderer.fixedNow), "Full quota")
    }

    func testAppAppearanceNSAppearanceMapping() {
        XCTAssertNil(AppAppearance.system.nsAppearance)
        XCTAssertEqual(AppAppearance.light.nsAppearance?.name, .aqua)
        XCTAssertEqual(AppAppearance.dark.nsAppearance?.name, .darkAqua)
    }

    func testScopeSummaryAndSphereBadgeFormatting() {
        XCTAssertEqual(MenuBarPopoverView.formatScopeSummary(accessMode: "read_write", spheres: ["all"]), "Read & write · All")
        XCTAssertEqual(MenuBarPopoverView.formatScopeSummary(accessMode: "read", spheres: []), "Read-only · All")
        XCTAssertEqual(MenuBarPopoverView.formatScopeSummary(accessMode: "read_write", spheres: ["work", "projects"]), "Read & write · 2 spaces")
        XCTAssertEqual(MenuBarPopoverView.formatScopeSummary(accessMode: "read", spheres: ["work"]), "Read-only · 1 space")

        XCTAssertEqual(MenuBarPopoverView.displaySphereLabel("project:vibecheck"), "vibecheck")
        XCTAssertEqual(MenuBarPopoverView.displaySphereLabel("PROJECT:core"), "core")
        XCTAssertEqual(MenuBarPopoverView.displaySphereLabel("work"), "work")
    }

    func testHeaderAndSessionSubtitleDeduplication() throws {
        XCTAssertEqual(
            MenuBarPopoverView.formatHeaderSubtitle(lastMessage: "Ani HQ · Linked", workspaceTitle: "Ani HQ"),
            "Linked"
        )
        XCTAssertEqual(
            MenuBarPopoverView.formatHeaderSubtitle(lastMessage: "Pairing code copied", workspaceTitle: "Ani HQ"),
            "Pairing code copied"
        )
        XCTAssertEqual(
            MenuBarPopoverView.formatHeaderSubtitle(lastMessage: "Ani HQ · Syncing…", workspaceTitle: "Ani HQ"),
            "Syncing…"
        )

        let now = EdithSnapshotRenderer.fixedNow
        let justNowMs = Int64(now.timeIntervalSince1970 * 1000) - 15_000
        let twoMinAgoMs = Int64(now.timeIntervalSince1970 * 1000) - 125_000

        let agyWorking = try JSONDecoder().decode(ActiveSessionEntry.self, from: Data("""
        {
          "repoKey": "edith",
          "cwd": "/Users/example/edith",
          "runtime": "antigravity",
          "label": "Antigravity",
          "lastEvent": "PreToolUse",
          "lastSeenMs": \(justNowMs),
          "recentTools": ["Running"],
          "terminal": { "hostAppName": "Antigravity" },
          "sessionState": "working"
        }
        """.utf8))
        XCTAssertEqual(ActiveSessionCard.formatMetaLine(session: agyWorking, now: now), "edith · Just now")

        let codexWorking = try JSONDecoder().decode(ActiveSessionEntry.self, from: Data("""
        {
          "repoKey": "edith",
          "cwd": "/Users/example/edith",
          "runtime": "codex",
          "label": "Codex",
          "lastEvent": "PreToolUse",
          "lastSeenMs": \(twoMinAgoMs),
          "recentTools": ["Edit"],
          "terminal": { "hostAppName": "Ghostty" },
          "sessionState": "working"
        }
        """.utf8))
        XCTAssertEqual(ActiveSessionCard.formatMetaLine(session: codexWorking, now: now), "edith · Ghostty · Edit · 2m ago")
    }

    func testPrioritizedLocalAgentsPlacesActiveSessionsFirst() throws {
        func makeAgent(harness: String, connected: Bool) throws -> LocalAgentEntry {
            try JSONDecoder().decode(LocalAgentEntry.self, from: Data("""
            {
              "harness": "\(harness)",
              "label": "\(harness)",
              "category": "cli",
              "iconSymbol": "terminal",
              "installed": true,
              "connected": \(connected),
              "connectionMode": "\(connected ? "hub" : "none")",
              "configPath": "~/.\(harness)"
            }
            """.utf8))
        }
        let session = try JSONDecoder().decode(ActiveSessionEntry.self, from: Data("""
        {"repoKey":"r","cwd":"/tmp/r","runtime":"agy","label":"Antigravity","lastEvent":"PreToolUse","lastSeenMs":1000,"recentTools":[],"sessionState":"working"}
        """.utf8))
        let agents = [
            try makeAgent(harness: "cursor", connected: false),
            try makeAgent(harness: "codex", connected: true),
            try makeAgent(harness: "antigravity", connected: true),
        ]
        let ordered = MenuBarPopoverView.prioritizedLocalAgents(agents, activeSessions: [session])
        XCTAssertEqual(ordered.map(\.harness), ["antigravity", "codex", "cursor"])
    }

    func testFriendlyAgentLabelSupportsAntigravityAliases() {
        XCTAssertEqual(RemoteWrapStatus.friendlyAgentLabel(for: "agy"), "Antigravity")
        XCTAssertEqual(RemoteWrapStatus.friendlyAgentLabel(for: "antigravity"), "Antigravity")
    }

    @MainActor
    func testWelcomeWindowControllerTransitionsPersistenceAndTestGuard() async {
        let suite = "computer.ani.engram.welcome.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send, defaults: defaults)
        let welcome = controller.welcomeWindow

        XCTAssertEqual(welcome.step, .signIn)
        XCTAssertFalse(welcome.hasCompletedWelcome)
        XCTAssertFalse(welcome.hasSkippedSignIn)
        XCTAssertFalse(welcome.shouldAutoShow(isSignedIn: false), "XCTest must never auto-open real NSWindow")
        XCTAssertTrue(welcome.shouldAutoShow(isSignedIn: false, ignoreTestEnvironment: true))
        XCTAssertFalse(welcome.shouldAutoShow(isSignedIn: true, ignoreTestEnvironment: true))

        // Opening in XCTest updates state cleanly without materializing an NSWindow.
        welcome.open(controller: controller)
        XCTAssertTrue(welcome.isPresented)
        XCTAssertFalse(welcome.hasOpenWindowForTesting)
        XCTAssertEqual(welcome.step, .signIn)

        // Skipping sign-in advances to setup and persists.
        welcome.skipSignIn()
        XCTAssertEqual(welcome.step, .setup)
        XCTAssertTrue(welcome.hasSkippedSignIn)
        XCTAssertTrue(defaults.bool(forKey: EdithWelcomeWindowController.skippedSignInKey))

        // Completing welcome persists completed flag and dismisses.
        welcome.completeAndClose()
        XCTAssertTrue(welcome.hasCompletedWelcome)
        XCTAssertTrue(defaults.bool(forKey: EdithWelcomeWindowController.completedKey))
        XCTAssertFalse(welcome.isPresented)
        XCTAssertFalse(welcome.shouldAutoShow(isSignedIn: false, ignoreTestEnvironment: true))

        // Signing in while on step 1 advances automatically to step 2.
        let freshWelcome = EdithWelcomeWindowController(defaults: defaults, initialStep: .signIn)
        freshWelcome.handleSignedInTransition(isSignedIn: false)
        XCTAssertEqual(freshWelcome.step, .signIn)
        freshWelcome.handleSignedInTransition(isSignedIn: true)
        XCTAssertEqual(freshWelcome.step, .setup)

        // Closing the window via windowWillClose marks welcome completed so it won't reopen every launch.
        let closeSuite = "computer.ani.engram.welcome.close.\(UUID().uuidString)"
        let closeDefaults = UserDefaults(suiteName: closeSuite)!
        defer { closeDefaults.removePersistentDomain(forName: closeSuite) }
        let closable = EdithWelcomeWindowController(defaults: closeDefaults)
        closable.open(controller: controller)
        XCTAssertFalse(closable.hasCompletedWelcome)
        closable.windowWillClose(Notification(name: NSWindow.willCloseNotification))
        try? await Task.sleep(nanoseconds: 20_000_000)
        XCTAssertTrue(closable.hasCompletedWelcome)
        XCTAssertFalse(closable.isPresented)
    }

    func testWelcomeHeadlinesAndBootPhaseAreZeroJargon() {
        let zero = WelcomeSetupView.headlineParts(connectedCount: 0)
        XCTAssertEqual(zero.lead, "Connect your AI apps.")
        XCTAssertEqual(zero.detail, "Personal assistants and coding tools, together.")

        let one = WelcomeSetupView.headlineParts(connectedCount: 1)
        XCTAssertEqual(one.lead, "You’re set.")
        XCTAssertEqual(one.detail, "1 agent ready.")

        let three = WelcomeSetupView.headlineParts(connectedCount: 3)
        XCTAssertEqual(three.lead, "You’re set.")
        XCTAssertEqual(three.detail, "3 agents ready.")

        let forbidden = ["daemon", "engramd", "relay", "gateway", "harness", "quarantine", "pty", "caps", "shim", "loopback", ":8787"]
        let phases: [HubBootPhase] = [
            .idle,
            .checking,
            .launching,
            .waitingForSocket(attempt: 1),
            .loadingWorkspace,
            .failed("Timed out"),
        ]
        for phase in phases {
            let lower = phase.headline.lowercased()
            for term in forbidden {
                XCTAssertFalse(lower.contains(term), "Boot phase headline '\(phase.headline)' leaked jargon '\(term)'")
            }
        }
    }

    @MainActor
    func testConnectAndDisconnectUseFriendlyAgentLabels() async throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)

        controller.connectAgent("t3-code")
        try admin.take("POST", "/admin/agents/connect", ["harness": "t3-code"])(200, Data(#"{"ok":true}"#.utf8), nil)
        XCTAssertEqual(controller.actionFeedback?.message, "Connected T3 Code")
        let ov1 = try admin.take("GET", "/admin/overview")
        ov1(500, nil, nil)
        try await Task.sleep(nanoseconds: 20_000_000)

        controller.disconnectAgent("claude-code")
        try admin.take("POST", "/admin/agents/disconnect", ["harness": "claude-code", "revokeToken": true])(200, Data(#"{"ok":true}"#.utf8), nil)
        XCTAssertEqual(controller.actionFeedback?.message, "Disconnected Claude Code")
        let ov2 = try admin.take("GET", "/admin/overview")
        ov2(500, nil, nil)
        try await Task.sleep(nanoseconds: 20_000_000)
    }

    @MainActor
    func testOpenAgentOnPermissionSendsPassthroughToReleaseBlockingHook() async throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)
        let permissionJSON = """
        {
          "kind": "permission",
          "id": "lpr_codex_1",
          "localId": "lpr_codex_1",
          "title": "Codex · Run command",
          "subtitle": "May I check the updated workspace menu?",
          "harness": "codex",
          "agentLabel": "Codex",
          "project": "commerce",
          "tool": "Bash",
          "command": "node /private/tmp/aero-wsmenu-review-0101.cjs",
          "createdAt": "2027-01-01T05:10:07Z"
        }
        """
        let item = try JSONDecoder().decode(ApprovalEntry.self, from: Data(permissionJSON.utf8))
        controller.openAgentAndResolve(item, fromNotification: true)

        // Must immediately send `passthrough` with `openedAgent: true` so Codex/Claude renders its native prompt!
        try admin.take("POST", "/admin/approvals/resolve", [
            "kind": "permission",
            "id": "lpr_codex_1",
            "decision": "passthrough",
            "openedAgent": true,
        ])(200, Data(#"{"ok":true,"passthrough":true}"#.utf8), nil)
        XCTAssertNil(controller.actionFeedback, "Opening Warp via passthrough should stay quiet without a 'Decision saved' toast")

        // Verify follow-up focus-agent and overview refresh also fired cleanly.
        try admin.take("POST", "/admin/focus-agent", [
            "harness": "codex",
            "id": "lpr_codex_1",
            "project": "commerce",
        ])(200, Data(#"{"ok":true}"#.utf8), nil)
        try admin.take("GET", "/admin/overview")(500, nil, nil)
        try await Task.sleep(nanoseconds: 20_000_000)
    }
}
