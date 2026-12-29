import AppKit
import SwiftUI
import XCTest
@testable import EngramMenuBar

@MainActor
final class DesktopBridgeTests: XCTestCase {
    func testBundleAllowlistMapsExactSupportedAppsOnly() {
        XCTAssertEqual(DesktopAppSpec.spec(forBundleId: "com.google.antigravity")?.runtime, "antigravity")
        XCTAssertEqual(DesktopAppSpec.spec(forBundleId: "com.todesktop.230313mzl4w4u92")?.runtime, "cursor")
        XCTAssertEqual(DesktopAppSpec.spec(forBundleId: "com.anthropic.claudefordesktop")?.runtime, "claude-desktop")
        XCTAssertEqual(DesktopAppSpec.spec(forBundleId: "com.openai.codex")?.runtime, "chatgpt")
        XCTAssertEqual(DesktopAppSpec.spec(forBundleId: "com.openai.chat")?.runtime, "chatgpt")
        XCTAssertNil(DesktopAppSpec.spec(forBundleId: "com.apple.Terminal"))
        XCTAssertNil(DesktopAppSpec.spec(forBundleId: "com.spoofed.app"))
    }

    func testParseScreenLockedMatchesMacOSCGSessionDictionary() {
        // Nil dictionary or off-console fails closed (locked).
        XCTAssertTrue(DesktopAccessibilityEngine.parseScreenLocked(from: nil))
        XCTAssertTrue(DesktopAccessibilityEngine.parseScreenLocked(from: ["kCGSSessionOnConsoleKey": 0]))
        XCTAssertTrue(DesktopAccessibilityEngine.parseScreenLocked(from: [:]))

        // Live macOS omits CGSSessionScreenIsLocked while unlocked and sets kCGSSessionOnConsoleKey = 1.
        XCTAssertFalse(DesktopAccessibilityEngine.parseScreenLocked(from: ["kCGSSessionOnConsoleKey": 1]))
        XCTAssertFalse(DesktopAccessibilityEngine.parseScreenLocked(from: ["kCGSSessionOnConsoleKey": true]))

        // Explicit locked flag returns true.
        XCTAssertTrue(DesktopAccessibilityEngine.parseScreenLocked(from: [
            "kCGSSessionOnConsoleKey": 1,
            "CGSSessionScreenIsLocked": 1,
        ]))
        XCTAssertTrue(DesktopAccessibilityEngine.parseScreenLocked(from: [
            "kCGSSessionOnConsoleKey": 1,
            "CGSSessionScreenIsLocked": true,
        ]))
    }

    func testComposerSelectionRejectsSearchAndPrefersBottomComposer() {
        let win = CGRect(x: 0, y: 0, width: 1200, height: 800)
        let searchBar = DesktopComposerCandidate(
            index: 0,
            role: "AXTextField",
            descriptionText: "Search conversations",
            frame: CGRect(x: 20, y: 40, width: 260, height: 32),
            isSettable: true,
            isFocused: false
        )
        let filterField = DesktopComposerCandidate(
            index: 1,
            role: "AXTextField",
            descriptionText: "Filter files",
            frame: CGRect(x: 20, y: 600, width: 300, height: 36),
            isSettable: true,
            isFocused: false
        )
        let topInput = DesktopComposerCandidate(
            index: 2,
            role: "AXTextField",
            descriptionText: "Title",
            frame: CGRect(x: 300, y: 60, width: 400, height: 28),
            isSettable: true,
            isFocused: false
        )
        let bottomComposer = DesktopComposerCandidate(
            index: 3,
            role: "AXTextArea",
            descriptionText: "Ask anything or reply",
            frame: CGRect(x: 300, y: 680, width: 640, height: 64),
            isSettable: true,
            isFocused: false
        )
        let readOnlyArea = DesktopComposerCandidate(
            index: 4,
            role: "AXTextArea",
            descriptionText: "Message history",
            frame: CGRect(x: 300, y: 200, width: 640, height: 400),
            isSettable: false,
            isFocused: false
        )

        let monacoEditor = DesktopComposerCandidate(
            index: 5,
            role: "AXTextArea",
            descriptionText: "Editor content",
            frame: CGRect(x: 200, y: 100, width: 800, height: 600),
            isSettable: true,
            isFocused: true
        )

        let picked = DesktopComposerCandidate.selectBest(
            from: [searchBar, filterField, topInput, monacoEditor, bottomComposer, readOnlyArea],
            in: win
        )
        XCTAssertEqual(picked?.index, 3)

        // Only search/filter/editor/read-only elements -> returns nil (never blind-pastes into code or search).
        XCTAssertNil(
            DesktopComposerCandidate.selectBest(
                from: [searchBar, filterField, monacoEditor, readOnlyArea],
                in: win
            )
        )
    }

    func testRemoteDesktopBridgeCardLightAndDarkSnapshots() throws {
        guard let dir = ProcessInfo.processInfo.environment["ENGRAM_SNAPSHOT_DIR"], !dir.isEmpty else {
            return
        }
        let outDir = URL(fileURLWithPath: dir, isDirectory: true)
        try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

        let gallery = VStack(spacing: EdithTokens.Space.sm) {
            RemoteDesktopBridgeCard(
                enabled: false,
                accessibilityTrusted: false,
                screenLocked: false,
                detectedAppLabels: [],
                error: nil,
                onToggle: { _ in },
                onGrantAccess: {},
                onCheckAgain: {}
            )
            RemoteDesktopBridgeCard(
                enabled: true,
                accessibilityTrusted: false,
                screenLocked: false,
                detectedAppLabels: [],
                error: nil,
                onToggle: { _ in },
                onGrantAccess: {},
                onCheckAgain: {}
            )
            RemoteDesktopBridgeCard(
                enabled: true,
                accessibilityTrusted: true,
                screenLocked: true,
                detectedAppLabels: ["Antigravity", "Cursor"],
                error: nil,
                onToggle: { _ in },
                onGrantAccess: {},
                onCheckAgain: {}
            )
            RemoteDesktopBridgeCard(
                enabled: true,
                accessibilityTrusted: true,
                screenLocked: false,
                detectedAppLabels: ["Antigravity", "Cursor", "Claude Desktop", "ChatGPT"],
                error: nil,
                onToggle: { _ in },
                onGrantAccess: {},
                onCheckAgain: {}
            )
        }
        .padding(EdithTokens.Space.md)
        .frame(width: 390)
        .background(EdithBrand.surface)

        for (schemeName, scheme) in [("light", ColorScheme.light), ("dark", ColorScheme.dark)] {
            let renderer = ImageRenderer(content: gallery.environment(\.colorScheme, scheme))
            renderer.scale = 2.0
            guard let nsImage = renderer.nsImage,
                  let tiff = nsImage.tiffRepresentation,
                  let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:])
            else {
                XCTFail("Failed to render \(schemeName) snapshot")
                return
            }
            try png.write(to: outDir.appendingPathComponent("desktop-bridge-card-\(schemeName).png"))
        }
    }

    func testActivityClassifierDetectsGeneratingAndExcludesComposerDraft() {
        let result = DesktopActivityClassifier.classify(
            stopButtonDetected: true,
            hasBusyIndicator: false,
            rawSnippets: [
                "Send",
                "my secret draft message in progress",
                "Thinking about Metal shaders",
                "Running cargo test --workspace",
                "Thinking about Metal shaders",
            ],
            composerValue: "my secret draft message in progress",
            appLabel: "Antigravity"
        )
        XCTAssertTrue(result.isGenerating)
        XCTAssertEqual(result.activityPhase, "thinking")
        XCTAssertEqual(result.activityDetail, "Thinking about Metal shaders")
        XCTAssertEqual(result.feedLines.count, 2)
        XCTAssertFalse(result.feedLines.contains { $0.contains("secret draft") })

        XCTAssertTrue(DesktopActivityClassifier.looksLikeStopButton(title: "Stop generating", description: nil))
        XCTAssertFalse(DesktopActivityClassifier.looksLikeStopButton(title: "Nonstop mode", description: nil))
    }

    func testActivityClassifierSpatialFilteringExcludesSidebarsAndFooter() {
        let composerFrame = CGRect(x: 300, y: 680, width: 600, height: 64)
        let snippets = [
            // Left sidebar chrome (outside chat column)
            DesktopTextSnippet(text: "50 of 58 tasks done", frame: CGRect(x: 16, y: 200, width: 180, height: 18)),
            DesktopTextSnippet(text: "Threads", frame: CGRect(x: 16, y: 120, width: 120, height: 18)),
            // Right git sidebar chrome (outside chat column)
            DesktopTextSnippet(text: "Select a repository to see its changes", frame: CGRect(x: 980, y: 240, width: 220, height: 32)),
            // Footer pills at or below composer top
            DesktopTextSnippet(text: "Opus 5.5", frame: CGRect(x: 310, y: 748, width: 90, height: 18)),
            DesktopTextSnippet(text: "Medium", frame: CGRect(x: 410, y: 748, width: 70, height: 18)),
            // Real chat snippets above composer in the chat column (intentionally out of order)
            DesktopTextSnippet(text: "Finished updating the spatial filter logic.", frame: CGRect(x: 320, y: 520, width: 420, height: 22)),
            DesktopTextSnippet(text: "Running cargo test --workspace now.", frame: CGRect(x: 320, y: 310, width: 380, height: 22)),
        ]
        let result = DesktopActivityClassifier.classify(
            stopButtonDetected: false,
            hasBusyIndicator: false,
            snippets: snippets,
            composerFrame: composerFrame,
            composerValue: nil,
            appLabel: "Claude Desktop"
        )
        XCTAssertEqual(result.feedLines, [
            "Running cargo test --workspace now.",
            "Finished updating the spatial filter logic.",
        ])
        XCTAssertEqual(result.activityDetail, "Finished updating the spatial filter logic.")
    }

    func testActivityClassifierIgnoresBarePermissionCodeMentions() {
        let mention = DesktopActivityClassifier.classify(
            stopButtonDetected: false,
            hasBusyIndicator: false,
            rawSnippets: ["Notification(permission_prompt)"],
            composerValue: nil,
            appLabel: "Antigravity"
        )
        XCTAssertEqual(mention.activityPhase, "idle")

        let realPrompt = DesktopActivityClassifier.classify(
            stopButtonDetected: false,
            hasBusyIndicator: false,
            rawSnippets: ["Claude needs your permission to use Bash"],
            composerValue: nil,
            appLabel: "Claude Desktop"
        )
        XCTAssertEqual(realPrompt.activityPhase, "waiting")

        let approvalPrompt = DesktopActivityClassifier.classify(
            stopButtonDetected: false,
            hasBusyIndicator: false,
            rawSnippets: ["Waiting for approval to run npm test"],
            composerValue: nil,
            appLabel: "Cursor"
        )
        XCTAssertEqual(approvalPrompt.activityPhase, "waiting")
    }

    func testSuperAgentAndLiveFeedLightAndDarkSnapshots() throws {
        // Verify JSON decoding for liveActivity + recentFeed and SuperAgentRouteResponse.
        let sessionJSON = """
        {
          "repoKey": "engram",
          "cwd": "/Users/dev/engram",
          "runtime": "antigravity",
          "label": "Antigravity",
          "sessionId": "agy-1",
          "lastEvent": "DesktopBridge",
          "lastSeenMs": 1700000000000,
          "recentTools": ["cargo test"],
          "sessionState": "working",
          "liveActivity": {
            "phase": "running_tool",
            "detail": "Running cargo test --workspace",
            "tool": "cargo test",
            "sinceMs": 1700000000000,
            "latestFeed": "Compiling engramd v0.1.0"
          },
          "recentFeed": [
            {"role": "thinking", "title": "Reasoning", "text": "Checking Metal refraction math", "timestampMs": 1700000000000},
            {"role": "tool_use", "title": "Bash", "text": "cargo test --workspace", "timestampMs": 1700000001000}
          ]
        }
        """
        let entry = try JSONDecoder().decode(ActiveSessionEntry.self, from: Data(sessionJSON.utf8))
        XCTAssertEqual(entry.liveActivity?.isWorking, true)
        XCTAssertEqual(entry.recentFeed?.count, 2)

        let routeJSON = """
        {
          "ok": true,
          "route": {
            "kind": "steer",
            "target": {
              "id": "engram:antigravity:agy-1",
              "runtime": "antigravity",
              "label": "Antigravity",
              "repoKey": "engram",
              "repoName": "engram",
              "sessionId": "agy-1",
              "state": "working",
              "isDesktopBridge": true
            },
            "prompt": "run the iOS snapshot tests",
            "confidence": "high"
          }
        }
        """
        let decodedRoute = try JSONDecoder().decode(SuperAgentRouteResponse.self, from: Data(routeJSON.utf8))
        guard case .steer(let target, let prompt, let conf) = decodedRoute.route else {
            return XCTFail("Expected steer route")
        }
        XCTAssertEqual(target.runtime, "antigravity")
        XCTAssertEqual(prompt, "run the iOS snapshot tests")
        XCTAssertEqual(conf, "high")

        guard let dir = ProcessInfo.processInfo.environment["ENGRAM_SNAPSHOT_DIR"], !dir.isEmpty else {
            return
        }
        let outDir = URL(fileURLWithPath: dir, isDirectory: true)
        try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

        let gallery = VStack(spacing: EdithTokens.Space.sm) {
            SuperAgentCommandCard(
                prompt: .constant("Tell Antigravity to run iOS tests"),
                isLoading: false,
                route: decodedRoute.route,
                confirmedMessage: nil,
                errorMessage: nil,
                workingCount: 2,
                waitingCount: 1,
                onSubmit: {},
                onConfirmSend: { _ in },
                onConfirmGate: { _, _ in },
                onCancel: {}
            )
            SuperAgentCommandCard(
                prompt: .constant(""),
                isLoading: false,
                route: nil,
                confirmedMessage: "Sent to Antigravity · engram",
                errorMessage: nil,
                workingCount: 1,
                waitingCount: 0,
                onSubmit: {},
                onConfirmSend: { _ in },
                onConfirmGate: { _, _ in },
                onCancel: {}
            )
            ActiveSessionCard(
                session: entry,
                steerOpen: false,
                feedOpen: true,
                noteText: .constant(""),
                saveRule: false,
                isBusy: false,
                onFocus: {},
                onToggleFeed: {},
                onToggleSteer: {},
                onToggleSaveRule: {},
                onSendSteer: {}
            )
        }
        .padding(EdithTokens.Space.md)
        .frame(width: 390)
        .background(EdithBrand.surface)
        .environment(
            \.edithRenderContext,
            EdithRenderContext(
                now: Date(timeIntervalSince1970: 1_700_000_005),
                frozen: true,
                appearance: nil,
                opaqueMaterials: true
            )
        )

        for (schemeName, scheme) in [("light", ColorScheme.light), ("dark", ColorScheme.dark)] {
            let renderer = ImageRenderer(content: gallery.environment(\.colorScheme, scheme))
            renderer.scale = 2.0
            guard let nsImage = renderer.nsImage,
                  let tiff = nsImage.tiffRepresentation,
                  let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:])
            else {
                XCTFail("Failed to render \(schemeName) live-feed snapshot")
                return
            }
            try png.write(to: outDir.appendingPathComponent("super-agent-live-feed-\(schemeName).png"))
        }
    }

    func testAgentFocusMatcherDesktopTerminalTabsAndIdleSafety() {
        // 1. Antigravity IDE focused on matching project suppresses; different project does not.
        let agyEngramFocus = FrontmostFocusSnapshot(
            bundleId: "com.google.antigravity",
            appName: "Antigravity",
            pid: 55840,
            windowTitle: "engram — Antigravity",
            userIdleSeconds: 4,
            screenLocked: false
        )
        XCTAssertTrue(AgentFocusMatcher.isAgentFocused(
            runtime: "antigravity",
            project: "engram",
            cwd: "/Users/dev/repos/engram",
            terminalHostPid: nil,
            terminalHostAppName: nil,
            termProgram: nil,
            focus: agyEngramFocus
        ))
        XCTAssertFalse(AgentFocusMatcher.isAgentFocused(
            runtime: "antigravity",
            project: "inference",
            cwd: "/Users/dev/repos/inference",
            terminalHostPid: nil,
            terminalHostAppName: nil,
            termProgram: nil,
            focus: agyEngramFocus
        ))

        // 2. Locked screen or idle >= 60s must NEVER suppress alerts.
        let idleFocus = FrontmostFocusSnapshot(
            bundleId: "com.google.antigravity",
            appName: "Antigravity",
            pid: 55840,
            windowTitle: "engram — Antigravity",
            userIdleSeconds: 75,
            screenLocked: false
        )
        XCTAssertFalse(AgentFocusMatcher.isAgentFocused(
            runtime: "antigravity",
            project: "engram",
            cwd: "/Users/dev/repos/engram",
            terminalHostPid: nil,
            terminalHostAppName: nil,
            termProgram: nil,
            focus: idleFocus
        ))
        let lockedFocus = FrontmostFocusSnapshot(
            bundleId: "com.google.antigravity",
            appName: "Antigravity",
            pid: 55840,
            windowTitle: "engram — Antigravity",
            userIdleSeconds: 1,
            screenLocked: true
        )
        XCTAssertFalse(AgentFocusMatcher.isAgentFocused(
            runtime: "antigravity",
            project: "engram",
            cwd: "/Users/dev/repos/engram",
            terminalHostPid: nil,
            terminalHostAppName: nil,
            termProgram: nil,
            focus: lockedFocus
        ))

        // 3. Warp multi-tab disambiguation: Claude tab (✳) suppresses Claude Code, NOT agy!
        let warpClaudeFocus = FrontmostFocusSnapshot(
            bundleId: "dev.warp.Warp-Stable",
            appName: "Warp",
            pid: 718,
            windowTitle: "✳ Agent harness v1 shadow site",
            userIdleSeconds: 2,
            screenLocked: false
        )
        XCTAssertTrue(AgentFocusMatcher.isAgentFocused(
            runtime: "claude-code",
            project: "commerce",
            cwd: "/Users/dev/repos/commerce",
            terminalHostPid: 718,
            terminalHostAppName: "Warp",
            termProgram: "WarpTerminal",
            focus: warpClaudeFocus
        ))
        XCTAssertFalse(AgentFocusMatcher.isAgentFocused(
            runtime: "antigravity",
            project: "inference",
            cwd: "/Users/dev/repos/inference",
            terminalHostPid: nil,
            terminalHostAppName: nil,
            termProgram: nil,
            focus: warpClaudeFocus
        ))

        // 4. Warp agy tab (⚑ 1 needs you) suppresses agy, NOT Claude Code!
        let warpAgyFocus = FrontmostFocusSnapshot(
            bundleId: "dev.warp.Warp-Stable",
            appName: "Warp",
            pid: 718,
            windowTitle: "⚑ 1 needs you · inference",
            userIdleSeconds: 3,
            screenLocked: false
        )
        XCTAssertTrue(AgentFocusMatcher.isAgentFocused(
            runtime: "antigravity",
            project: "inference",
            cwd: "/Users/dev/repos/inference",
            terminalHostPid: nil,
            terminalHostAppName: nil,
            termProgram: nil,
            focus: warpAgyFocus
        ))
        XCTAssertFalse(AgentFocusMatcher.isAgentFocused(
            runtime: "claude-code",
            project: "commerce",
            cwd: "/Users/dev/repos/commerce",
            terminalHostPid: 718,
            terminalHostAppName: "Warp",
            termProgram: "WarpTerminal",
            focus: warpAgyFocus
        ))
    }
}
