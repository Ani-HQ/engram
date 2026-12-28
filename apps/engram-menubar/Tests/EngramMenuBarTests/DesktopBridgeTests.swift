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
}
