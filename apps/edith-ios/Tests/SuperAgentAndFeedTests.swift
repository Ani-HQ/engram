import SwiftUI
import UIKit
import XCTest
@testable import Edith

@MainActor
final class SuperAgentAndFeedTests: XCTestCase {
    func testLiveSessionActivityDecodesAndInfersFallback() throws {
        var session = LiveSession(id: "s-agy", epoch: 1)
        session.label = "Antigravity"
        session.status = "Running"
        let json: WireObject = [
            "phase": "running_tool",
            "detail": "Running cargo test --workspace",
            "tool": "cargo test",
            "sinceMs": 1_700_000_000_000,
            "latestFeed": "Compiling engramd",
        ]
        let decoded = try XCTUnwrap(LiveSessionActivity.decode(json))
        session.liveActivity = decoded
        XCTAssertTrue(session.effectiveActivity?.isWorking == true)
        XCTAssertEqual(session.effectiveActivity?.displayLabel, "Running cargo test --workspace")
        XCTAssertEqual(session.effectiveActivity?.latestFeed, "Compiling engramd")

        // Fallback when no explicit activity frame was sent yet.
        var fallback = LiveSession(id: "s-cc", epoch: 1)
        fallback.status = "Running"
        fallback.transcript = [
            TranscriptItem(id: "t1", role: .toolUse, title: "Bash", body: "swift test", timestampMS: 1_700_000_005_000)
        ]
        XCTAssertEqual(fallback.effectiveActivity?.phase, "running_tool")
        XCTAssertEqual(fallback.effectiveActivity?.displayLabel, "Running Bash…")
    }

    func testSuperAgentRouterHandlesSummarySteerDisambiguationAndReadOnly() {
        var agy = LiveSession(id: "s-agy", epoch: 1)
        agy.label = "Antigravity"
        agy.repo = "engram"
        agy.tier = "NativeRpc"
        agy.status = "Running"

        var cc1 = LiveSession(id: "s-cc-1", epoch: 1)
        cc1.label = "Claude Code"
        cc1.repo = "commerce"
        cc1.tier = "NativeRpc"

        var cc2 = LiveSession(id: "s-cc-2", epoch: 1)
        cc2.label = "Claude Code"
        cc2.repo = "inference"
        cc2.tier = "LivePty"

        let sessions = [agy, cc1, cc2]

        if case .summary(_, _, let working, let waiting) = SuperAgentRouter.route("what's running?", sessions: sessions) {
            XCTAssertEqual(working, 1)
            XCTAssertEqual(waiting, 0)
        } else {
            XCTFail("Expected summary")
        }

        if case .steer(let target, let prompt, let conf) = SuperAgentRouter.route("Tell Antigravity to run iOS tests", sessions: sessions) {
            XCTAssertEqual(target.id, "s-agy")
            XCTAssertEqual(prompt, "run iOS tests")
            XCTAssertEqual(conf, .high)
        } else {
            XCTFail("Expected high-confidence steer")
        }

        if case .steer(let target, _, let conf) = SuperAgentRouter.route("ask claude on commerce to check migration", sessions: sessions) {
            XCTAssertEqual(target.id, "s-cc-1")
            XCTAssertEqual(conf, .high)
        } else {
            XCTFail("Expected repo-disambiguated steer")
        }

        if case .ambiguous(_, _, let candidates) = SuperAgentRouter.route("tell claude to check logs", sessions: sessions) {
            XCTAssertEqual(candidates.count, 2)
        } else {
            XCTFail("Expected ambiguous match")
        }
    }

    func testSuperAgentOverlayLightAndDarkSnapshots() throws {
        let model = AppModel()
        let relay = EdithRelaySession()
        var agy = LiveSession(id: "s-agy", epoch: 1)
        agy.label = "Antigravity"
        agy.repo = "engram"
        agy.tier = "NativeRpc"
        agy.status = "Running"
        agy.liveActivity = LiveSessionActivity(
            phase: "running_tool",
            detail: "Running cargo test --workspace",
            tool: "cargo test",
            sinceMS: Int64(Date.now.timeIntervalSince1970 * 1000) - 12_000,
            latestFeed: "Compiling engramd v0.1.0"
        )
        let binding = HostBinding(
            deviceBytes: Data(repeating: 3, count: 16),
            hostID: "h1",
            label: "Mac.lan",
            routingID: Data(repeating: 4, count: 16),
            hostEd25519: Data(repeating: 1, count: 32),
            hostX25519: Data(repeating: 2, count: 32),
            relayURL: URL(string: "wss://engram.ani.computer/relay"),
            lanURL: nil,
            capsMask: 31
        )
        relay.installForTesting(binding: binding, state: .connected, sessions: [agy])

        let states: [(String, SuperAgentPhase, String?)] = [
            ("listening", .listening, "Tell Antigravity to run the iOS tests"),
            ("routed", .routed(.steer(session: agy, prompt: "run the iOS tests", confidence: .high)), "Tell Antigravity to run the iOS tests"),
            ("cancel", .cancelHold(tension: 0.92), "Actually, cancel that"),
            ("confirmed", .confirmed(message: "Sent to Antigravity", target: agy), nil),
        ]

        let outDir: URL? = ProcessInfo.processInfo.environment["EDITH_SNAPSHOT_DIR"].flatMap { raw in
            let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? nil : URL(fileURLWithPath: t, isDirectory: true)
        }
        if let outDir {
            try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
        }

        for (name, phase, text) in states {
            for (schemeName, scheme) in [("light", ColorScheme.light), ("dark", ColorScheme.dark)] {
                let view = EdithSuperAgentOverlay(
                    previewPhase: phase,
                    previewTranscript: text,
                    onOpenSession: { _ in },
                    onDismiss: {}
                )
                .environmentObject(model)
                .environmentObject(relay)
                .environment(\.colorScheme, scheme)
                .frame(width: 393, height: 852)

                let renderer = ImageRenderer(content: view)
                renderer.scale = 2.0
                if let uiImage = renderer.uiImage, let data = uiImage.pngData(), let outDir {
                    try data.write(to: outDir.appendingPathComponent("super-agent-\(name)-\(schemeName).png"))
                }
            }
        }

        // Also capture the live footer component cleanly.
        for (schemeName, scheme) in [("light", ColorScheme.light), ("dark", ColorScheme.dark)] {
            let footer = LiveActivityFooterView(activity: agy.liveActivity!)
                .padding(16)
                .frame(width: 393)
                .background(Theme.paper)
                .environment(\.colorScheme, scheme)
            let renderer = ImageRenderer(content: footer)
            renderer.scale = 2.0
            if let uiImage = renderer.uiImage, let data = uiImage.pngData(), let outDir {
                try data.write(to: outDir.appendingPathComponent("live-footer-\(schemeName).png"))
            }
        }
    }
}
