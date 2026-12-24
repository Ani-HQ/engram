import SwiftUI
import UIKit
import XCTest
@testable import Edith

/// Renders the new terminal, key pad and spawn sheet in Light and Dark inside
/// the hosted app. Set `TEST_RUNNER_EDITH_SNAPSHOT_DIR` to write PNGs to disk;
/// images are always attached to the test result.
@MainActor
final class SnapshotTests: XCTestCase {
    private let size = CGSize(width: 402, height: 874)

    // MARK: Fixtures

    static func run(_ start: Int, _ length: Int, fg: UInt32 = 0, bg: UInt32 = 0, attrs: Int = 0) -> [String: Any] {
        ["start": start, "len": length, "fg": fg, "bg": bg, "attrs": attrs]
    }

    static func demoScreen() throws -> TerminalScreen {
        let rows = [
            "$ swift test --parallel",
            "Building for debugging...",
            "[4/4] Compiling Edith TerminalPalette.swift",
            "Test Suite 'All tests' started",
            "✓ TerminalPaletteTests      5 passed",
            "✓ PTYInputEncoderTests      5 passed",
            "✗ SpawnFlowTests.testTimeout",
            "  error: expected 1 send, got 2",
            "  warning: 1 test skipped",
            "Executed 42 tests, with 1 failure",
            "$ git status --short",
            " M Sources/Views/TerminalView.swift",
            "?? Tests/TerminalExtTests.swift",
            "",
            " NORMAL  main  ↑1  terminal_ext_v1          ",
            "$ "
        ]
        var screen = TerminalScreen()
        try screen.apply(patch: [
            "rev": "12", "base_rev": NSNull(), "cols": 48, "rows": rows.count, "cursor_row": 15, "cursor_col": 2,
            "dirty_rows": rows.enumerated().map { ["row": $0.offset, "text": $0.element] }
        ])
        let style: WireObject = [
            "rev": "12", "part": 0, "total": 1,
            "rows": [
                ["row": 0, "runs": [run(0, 1, fg: 3, attrs: 1), run(2, 5, fg: 0x0100_000c, attrs: 1)]],
                ["row": 1, "runs": [run(0, 25, attrs: 2)]],
                ["row": 2, "runs": [run(0, 5, fg: 9), run(30, 18, fg: 0x0100_0045)]],
                ["row": 3, "runs": [run(0, 30, fg: 0x02ff_ff00)]],
                ["row": 4, "runs": [run(0, 1, fg: 3, attrs: 1), run(28, 8, fg: 3)]],
                ["row": 5, "runs": [run(0, 1, fg: 3, attrs: 1), run(28, 8, fg: 3)]],
                ["row": 6, "runs": [run(0, 1, fg: 2, attrs: 1), run(2, 26, fg: 2, attrs: 4)]],
                ["row": 7, "runs": [run(2, 6, fg: 10, attrs: 1)]],
                ["row": 8, "runs": [run(2, 8, fg: 4)]],
                ["row": 9, "runs": [run(19, 13, fg: 2, attrs: 1)]],
                ["row": 10, "runs": [run(0, 1, fg: 3, attrs: 1)]],
                ["row": 11, "runs": [run(1, 1, fg: 2), run(3, 32, fg: 0x0200_005f)]],
                ["row": 12, "runs": [run(0, 2, fg: 7), run(3, 27, fg: 0x0100_0006)]],
                ["row": 14, "runs": [run(0, 8, fg: 1, bg: 11, attrs: 1), run(8, 40, attrs: 8)]],
                ["row": 15, "runs": [run(0, 1, fg: 3, attrs: 1)]]
            ],
            "scrolled": [
                ["seq": "0", "text": "$ git pull --ff-only", "runs": [run(0, 1, fg: 3, attrs: 1)]],
                ["seq": "1", "text": "Updating 7561ec7..a3a9238", "runs": [run(9, 7, fg: 4), run(18, 7, fg: 4)]],
                ["seq": "2", "text": "Fast-forward", "runs": []]
            ]
        ]
        let decoded = try TerminalExtDecoder.decodeStyle(style)
        XCTAssertTrue(screen.apply(style: decoded))
        return screen
    }

    static func demoCatalog() -> HostCatalog {
        HostCatalog.decode(Data("""
        {"v":1,"host":"Studio","caps":31,"features":["terminal_ext_v1"],"limits":{"maxRemoteSessions":8},
         "agents":[{"id":"claude","label":"Claude Code","installed":true,"wrapped":true},
                   {"id":"codex","label":"Codex","installed":true,"wrapped":false},
                   {"id":"gemini","label":"Gemini CLI","installed":true,"wrapped":false},
                   {"id":"agy","label":"Antigravity","installed":true,"wrapped":false},
                   {"id":"aider","label":"aider","installed":false,"wrapped":false}],
         "repos":[{"id":"0123456789abcdef","name":"engram","path":"/Users/ani/repos/os/engram","lastActiveMs":2},
                  {"id":"fedcba9876543210","name":"edith-site","path":"/Users/ani/repos/edith-site","lastActiveMs":1}]}
        """.utf8))!
    }

    // MARK: Composites

    private struct TerminalComposite: View {
        let screen: TerminalScreen
        let writable: Bool

        var body: some View {
            VStack(spacing: 0) {
                HStack(spacing: DS.s3) {
                    BrandMark(name: "claude", size: 32)
                    VStack(alignment: .leading, spacing: DS.s0_5) {
                        Text("claude").font(Theme.cardTitle).foregroundStyle(Theme.ink)
                        Text("Studio · engram").font(Theme.meta).foregroundStyle(Theme.muted)
                    }
                    Spacer()
                    StatusPill(label: "Live terminal", tone: .neutral, icon: "terminal", dot: false, compact: true)
                }
                .padding(.horizontal, DS.s4)
                .padding(.vertical, DS.s3)
                TerminalView(screen: screen, cursor: writable ? .writable : .readOnly, sizeLocked: !writable)
                    .padding(.horizontal, DS.s4)
                    .frame(maxHeight: .infinity)
                VStack(spacing: 0) {
                    InsetDivider(color: Theme.line)
                    if writable {
                        QuickKeyPad(enabled: true) { _ in }
                        SteerBar(title: "Type in terminal", enabled: true, terminal: true,
                                 initialDraft: "run the failing test again") { _ in true }
                    } else {
                        TerminalLockStrip {}
                    }
                }
                .background(.regularMaterial)
            }
            .padding(.top, 8)
            .padding(.bottom, 8)
            .background(Theme.paper)
        }
    }

    private struct SpawnComposite: View {
        @State var agentID: String? = "claude"
        @State var directory: SpawnDirectoryChoice? = .repo("0123456789abcdef")
        @State var custom = ""
        @State var prompt = "Fix the failing SpawnFlowTests timeout test"

        var body: some View {
            NavigationStack {
                SpawnSessionForm(
                    catalog: SnapshotTests.demoCatalog(), catalogTimedOut: false, allowed: true, canTypePrompt: true,
                    phase: .idle, agentID: $agentID, directory: $directory, customPath: $custom, prompt: $prompt
                )
                .navigationTitle("New session")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") {}.foregroundStyle(Theme.ink) }
                }
            }
        }
    }

    // MARK: Rendering

    private func render<V: View>(_ view: V, name: String, style: UIUserInterfaceStyle) async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(origin: .zero, size: size)
        window.overrideUserInterfaceStyle = style
        let host = UIHostingController(rootView: view.tint(Theme.accent))
        host.overrideUserInterfaceStyle = style
        window.rootViewController = host
        window.isHidden = false
        host.view.frame = window.bounds
        host.view.layoutIfNeeded()
        try await Task.sleep(for: .milliseconds(900))
        host.view.layoutIfNeeded()
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        window.isHidden = true
        XCTAssertEqual(image.size, size)
        let png = try XCTUnwrap(image.pngData())
        XCTAssertGreaterThan(png.count, 20_000, "rendered content, not a blank frame")
        let attachment = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let directory = ProcessInfo.processInfo.environment["EDITH_SNAPSHOT_DIR"], !directory.isEmpty {
            let url = URL(fileURLWithPath: directory, isDirectory: true)
            try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
            try png.write(to: url.appendingPathComponent("\(name).png"))
        }
    }

    func testRenderTerminalQuickKeysLightAndDark() async throws {
        let screen = try Self.demoScreen()
        try await render(TerminalComposite(screen: screen, writable: true), name: "terminal-quickkeys-light", style: .light)
        try await render(TerminalComposite(screen: screen, writable: true), name: "terminal-quickkeys-dark", style: .dark)
    }

    func testRenderReadOnlyTerminalLightAndDark() async throws {
        let screen = try Self.demoScreen()
        try await render(TerminalComposite(screen: screen, writable: false), name: "terminal-readonly-light", style: .light)
        try await render(TerminalComposite(screen: screen, writable: false), name: "terminal-readonly-dark", style: .dark)
    }

    func testRenderSpawnSheetLightAndDark() async throws {
        try await render(SpawnComposite(), name: "spawn-sheet-light", style: .light)
        try await render(SpawnComposite(), name: "spawn-sheet-dark", style: .dark)
    }
}
