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

    func testQueuedSteerStateClassificationAndSnapshots() throws {
        let queued = TranscriptItem(id: "steer-status-00112233445566778899aabbccddeeff", role: .system, title: nil, body: "Queued for agent’s next tool turn", isError: false, timestampMS: 1001)
        let sending = TranscriptItem(id: "steer-status-11112233445566778899aabbccddeeff", role: .system, title: nil, body: "Sending now…", isError: false, timestampMS: 1002)
        let sent = TranscriptItem(id: "steer-status-22112233445566778899aabbccddeeff", role: .system, title: nil, body: "Sent now to Antigravity on your Mac", isError: false, timestampMS: 1003)
        let cancelled = TranscriptItem(id: "steer-status-33112233445566778899aabbccddeeff", role: .system, title: "cancelled", body: "Cancelled", isError: false, timestampMS: 1004)
        let failed = TranscriptItem(id: "steer-status-44112233445566778899aabbccddeeff", role: .system, title: nil, body: "Claude Code steering turn timed out — queued for next tool turn", isError: true, timestampMS: 1005)

        XCTAssertEqual(QueuedSteerVisualState.classify(queued), .queued)
        XCTAssertEqual(QueuedSteerVisualState.classify(sending), .sending)
        XCTAssertEqual(QueuedSteerVisualState.classify(sent), .sent)
        XCTAssertEqual(QueuedSteerVisualState.classify(cancelled), .cancelled)
        XCTAssertEqual(QueuedSteerVisualState.classify(failed), .error)

        // Verify local optimistic status update and relay permits for steerNow / cancelQueuedSteer.
        var session = LiveSession(id: "s-agy", epoch: 1)
        session.tier = "NativeRpc"
        session.status = "Running"
        let cmdID = "00112233445566778899aabbccddeeff"
        session.appendLocalSteer("What’s running?", commandID: cmdID, timestampMS: 1_700_000_000_000)
        session.updateLocalSteerStatus(commandID: cmdID, body: "Sending now…", timestampMS: 1_700_000_000_500)
        XCTAssertEqual(session.transcript.count, 2)
        XCTAssertEqual(session.transcript.last?.id, "steer-status-\(cmdID)")
        XCTAssertEqual(session.transcript.last?.body, "Sending now…")

        let relay = EdithRelaySession()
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
        relay.installForTesting(binding: binding, state: .connected, sessions: [session])
        XCTAssertTrue(relay.permits(.steerNow(originalCommandID: cmdID, text: "What’s running?"), in: session))
        XCTAssertTrue(relay.permits(.cancelQueuedSteer(originalCommandID: cmdID), in: session))
        XCTAssertFalse(relay.permits(.steerNow(originalCommandID: "bad-id", text: "hi"), in: session))
        XCTAssertFalse(relay.permits(.cancelQueuedSteer(originalCommandID: "bad-id"), in: session))

        let outDir: URL? = ProcessInfo.processInfo.environment["EDITH_SNAPSHOT_DIR"].flatMap { raw in
            let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? nil : URL(fileURLWithPath: t, isDirectory: true)
        }
        if let outDir {
            try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
        }

        let transcriptItems: [TranscriptItem] = [
            TranscriptItem(id: "steer-00112233445566778899aabbccddeeff", role: .user, title: nil, body: "What’s running?", isError: false, timestampMS: 1000),
            queued,
            TranscriptItem(id: "steer-11112233445566778899aabbccddeeff", role: .user, title: nil, body: "Skip the slow integration build and check tests", isError: false, timestampMS: 1010),
            sending,
            TranscriptItem(id: "steer-22112233445566778899aabbccddeeff", role: .user, title: nil, body: "Looks good, ship it", isError: false, timestampMS: 1020),
            sent,
            TranscriptItem(id: "steer-33112233445566778899aabbccddeeff", role: .user, title: nil, body: "Hold off on deploy", isError: false, timestampMS: 1030),
            cancelled,
            TranscriptItem(id: "steer-44112233445566778899aabbccddeeff", role: .user, title: nil, body: "Run the SwiftUI snapshot test", isError: false, timestampMS: 1040),
            failed,
        ]

        for (schemeName, scheme) in [("light", ColorScheme.light), ("dark", ColorScheme.dark)] {
            let view = TranscriptView(
                items: transcriptItems,
                canSteer: true,
                onSendQueuedNow: { _, _ in },
                onCancelQueued: { _ in }
            )
            .padding(16)
            .frame(width: 393)
            .background(Theme.paper)
            .environment(\.colorScheme, scheme)

            let renderer = ImageRenderer(content: view)
            renderer.scale = 2.0
            let uiImage = try XCTUnwrap(renderer.uiImage)
            if let data = uiImage.pngData(), let outDir {
                try data.write(to: outDir.appendingPathComponent("queued-steer-\(schemeName).png"))
            }
        }
    }
}
