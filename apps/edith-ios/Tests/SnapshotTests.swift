import Security
import SwiftUI
import UIKit
import XCTest
@testable import Edith

/// Renders Edith iOS primitives and all 11 screens in Light and Dark inside the
/// hosted app. Set `TEST_RUNNER_EDITH_SNAPSHOT_DIR` to write PNGs to disk;
/// images are always attached to the test result.
@MainActor
final class SnapshotTests: XCTestCase {
    private nonisolated static let phone393 = CGSize(width: 393, height: 852)
    private nonisolated static let phone375 = CGSize(width: 375, height: 812)

    private var ephemeralKeychainServices: [String] = []

    override func tearDown() {
        for service in ephemeralKeychainServices {
            SecItemDelete([
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service
            ] as CFDictionary)
        }
        ephemeralKeychainServices.removeAll()
        super.tearDown()
    }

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

    static func demoCatalog(extraRepos: Bool = false) -> HostCatalog {
        var repos = [
            "{\"id\":\"0123456789abcdef\",\"name\":\"engram\",\"path\":\"/Users/ani/repos/os/engram\",\"lastActiveMs\":7}",
            "{\"id\":\"fedcba9876543210\",\"name\":\"edith-site\",\"path\":\"/Users/ani/repos/edith-site\",\"lastActiveMs\":6}"
        ]
        if extraRepos {
            repos += [
                "{\"id\":\"1111111111111111\",\"name\":\"edith-relay\",\"path\":\"/Users/ani/repos/edith-relay\",\"lastActiveMs\":5}",
                "{\"id\":\"2222222222222222\",\"name\":\"agent-protocol\",\"path\":\"/Users/ani/repos/agent-protocol\",\"lastActiveMs\":4}",
                "{\"id\":\"3333333333333333\",\"name\":\"design-tokens\",\"path\":\"/Users/ani/repos/design-tokens\",\"lastActiveMs\":3}",
                "{\"id\":\"4444444444444444\",\"name\":\"docs-hub\",\"path\":\"/Users/ani/repos/docs-hub\",\"lastActiveMs\":2}",
                "{\"id\":\"5555555555555555\",\"name\":\"mobile-ffi\",\"path\":\"/Users/ani/repos/mobile-ffi\",\"lastActiveMs\":1}"
            ]
        }
        return HostCatalog.decode(Data("""
        {"v":1,"host":"Studio","caps":31,"features":["terminal_ext_v1"],"limits":{"maxRemoteSessions":8},
         "agents":[{"id":"claude","label":"Claude Code","installed":true,"wrapped":true},
                   {"id":"codex","label":"Codex","installed":true,"wrapped":false},
                   {"id":"gemini","label":"Gemini CLI","installed":true,"wrapped":false},
                   {"id":"agy","label":"Antigravity","installed":true,"wrapped":false},
                   {"id":"aider","label":"aider","installed":false,"wrapped":false}],
         "repos":[\(repos.joined(separator: ","))]}
        """.utf8))!
    }

    private func makeSignedInGateway() async throws -> GatewayClient {
        let service = "computer.ani.edith.ios.snapshots." + UUID().uuidString
        ephemeralKeychainServices.append(service)
        let store = KeychainStore(service: service)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [GatewayFixture.self]
        let baseURL = try GatewayClient.baseURL("https://example.invalid")
        let gateway = try GatewayClient(baseURL: baseURL, store: store, configuration: config)
        try await gateway.signIn(email: "member@example.invalid", code: "4829")
        return gateway
    }

    private func makeSignedOutGateway() throws -> GatewayClient {
        let service = "computer.ani.edith.ios.snapshots." + UUID().uuidString
        ephemeralKeychainServices.append(service)
        let store = KeychainStore(service: service)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [GatewayFixture.self]
        let baseURL = try GatewayClient.baseURL("https://example.invalid")
        return try GatewayClient(baseURL: baseURL, store: store, configuration: config)
    }

    private func decodeRequest(_ fields: [String: Any]) throws -> AttentionRequest {
        try JSONDecoder().decode(AttentionRequest.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    private func permissionRequest() throws -> AttentionRequest {
        var json = InboxFixture.question
        json["id"] = "ear_" + String(repeating: "1", count: 32)
        json["title"] = "Run Swift test suite"
        json["summary"] = "Execute the full iOS test suite with **parallel** workers and *strict* output."
        json["kind"] = "permission"
        json["product"] = "claude-code"
        json["project"] = "engram"
        json["host"] = "Mac Studio"
        json["nativeOptions"] = []
        json["operation"] = [
            "tool": "Bash",
            "command": "xcodebuild test -project Edith.xcodeproj -scheme Edith -destination 'platform=iOS Simulator,name=iPhone 16 Pro'",
            "cwd": "/Users/ani/repos/os/engram/apps/edith-ios"
        ]
        return try decodeRequest(json)
    }

    private func questionRequest() throws -> AttentionRequest {
        var json = InboxFixture.question
        json["id"] = "ear_" + String(repeating: "2", count: 32)
        json["project"] = "engram"
        json["host"] = "Mac Studio"
        return try decodeRequest(json)
    }

    private func readOnlyRequest() throws -> AttentionRequest {
        var json = InboxFixture.question
        json["id"] = "ear_" + String(repeating: "3", count: 32)
        json["title"] = "Deploy staging build"
        json["summary"] = "Waiting for confirmation in local session."
        json["kind"] = "permission"
        json["product"] = "cursor"
        json["project"] = "edith-site"
        json["canDecide"] = false
        json["decisionUnavailableReason"] = "Scope requires local approval on Mac Studio."
        json["nativeOptions"] = []
        return try decodeRequest(json)
    }

    private func resolvedRequest() throws -> AttentionRequest {
        var json = InboxFixture.question
        json["id"] = "ear_" + String(repeating: "4", count: 32)
        json["title"] = "Format changed Swift files"
        json["status"] = "acknowledged"
        json["canDecide"] = false
        json["product"] = "codex"
        json["project"] = "engram"
        json["nativeOptions"] = []
        return try decodeRequest(json)
    }

    private func makeGate(
        expired: Bool = false,
        kind: String = "Exec",
        summary: String = "Bash · swift test --parallel --filter TerminalResizeTests",
        taint: String = ""
    ) throws -> SessionGate {
        let delta: TimeInterval = expired ? -120 : 285
        let expiryMs = String(Int64((Date.now.timeIntervalSince1970 + delta) * 1000))
        return try SessionGate([
            "boot_epoch": "1",
            "gate_id": String(repeating: "ab", count: 16),
            "operation_digest": [UInt8](repeating: 0x4a, count: 32),
            "expires_at_ms": expiryMs,
            "kind": kind,
            "summary": summary,
            "repo": "/Users/ani/repos/os/engram",
            "taint": taint
        ])
    }

    private func makeLivePtySession(id: String = "pty1", label: String = "Claude Code", readOnly: Bool = false) throws -> LiveSession {
        var session = try CapabilityTests.ptySession(id: id, readOnly: readOnly)
        session.label = label
        session.screen = try Self.demoScreen()
        return session
    }

    private func makeObservedSession(id: String = "obs1") throws -> LiveSession {
        var session = LiveSession(id: id, epoch: 3)
        _ = try session.apply(SessionEnvelope(id: id, epoch: 3, sequence: 1, body: [
            "Event": ["Status": ["tier": "ObservedHook", "status": "Running"]]
        ]))
        session.label = "Cursor"
        _ = try session.apply(SessionEnvelope(id: id, epoch: 3, sequence: 2, body: [
            "Event": ["Output": ["Text": "Updated `Theme.swift` with **EdithToggleStyle** and *reduced motion* support."]]
        ]))
        _ = try session.apply(SessionEnvelope(id: id, epoch: 3, sequence: 3, body: [
            "Event": ["Output": ["Diff": """
            --- a/Sources/Views/Theme.swift
            +++ b/Sources/Views/Theme.swift
            @@ -10,2 +10,3 @@
            -    static let springPress = Animation.spring(response: 0.24, dampingFraction: 0.78)
            +    static let springPress = Animation.spring(response: 0.24, dampingFraction: 0.78)
            +    static let springToggle = Animation.spring(response: 0.28, dampingFraction: 0.82)
            """]]
        ]))
        return session
    }

    private func makeNativeRpcSession(id: String = "rpc1", withGate: Bool = true) throws -> LiveSession {
        var session = LiveSession(id: id, epoch: 2)
        _ = try session.apply(SessionEnvelope(id: id, epoch: 2, sequence: 1, body: [
            "Event": ["Status": ["tier": "NativeRpc", "status": withGate ? "WaitingPermission" : "Running"]]
        ]))
        session.label = "Codex"
        if withGate {
            session.gates = [try makeGate()]
        }
        return session
    }

    private func makeErrorSession(id: String = "err1") throws -> LiveSession {
        var session = LiveSession(id: id, epoch: 1)
        _ = try session.apply(SessionEnvelope(id: id, epoch: 1, sequence: 1, body: [
            "Event": ["Status": ["tier": "LivePty", "status": "Error"]]
        ]))
        session.label = "Gemini CLI"
        return session
    }

    // MARK: Rendering Engine

    private func render<V: View>(
        _ view: V,
        name: String,
        style: UIUserInterfaceStyle,
        size: CGSize = SnapshotTests.phone393
    ) async throws {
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
        try await Task.sleep(for: .milliseconds(250))
        host.view.layoutIfNeeded()
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        window.isHidden = true
        XCTAssertEqual(image.size, size)
        let png = try XCTUnwrap(image.pngData())
        XCTAssertGreaterThan(png.count, 10_000, "rendered content for \(name), not a blank frame")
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

    private func renderPair<V: View>(
        _ view: V,
        baseName: String,
        size: CGSize = SnapshotTests.phone393
    ) async throws {
        try await render(view, name: "\(baseName)-light", style: .light, size: size)
        try await render(view, name: "\(baseName)-dark", style: .dark, size: size)
    }

    // MARK: 1 & 2. Design System Primitives Gallery

    private struct PrimitivesControlsGallery: View {
        @State private var segment = "actionable"

        var body: some View {
            ScrollView {
                VStack(alignment: .leading, spacing: DS.s5) {
                    SectionHeader("Toggles", uppercase: true)
                    GroupedListCard {
                        Toggle("Off", isOn: .constant(false))
                            .toggleStyle(EdithToggleStyle())
                            .padding(.horizontal, DS.s4)
                        InsetDivider(inset: DS.s4)
                        Toggle("On", isOn: .constant(true))
                            .toggleStyle(EdithToggleStyle())
                            .padding(.horizontal, DS.s4)
                        InsetDivider(inset: DS.s4)
                        Toggle("Disabled off", isOn: .constant(false))
                            .toggleStyle(EdithToggleStyle())
                            .disabled(true)
                            .padding(.horizontal, DS.s4)
                        InsetDivider(inset: DS.s4)
                        Toggle("Disabled on", isOn: .constant(true))
                            .toggleStyle(EdithToggleStyle())
                            .disabled(true)
                            .padding(.horizontal, DS.s4)
                    }

                    SectionHeader("Segmented", uppercase: true)
                    EdithSegmented(selection: $segment, options: [
                        EdithSegmentedOption(value: "actionable", label: "Actionable (3)"),
                        EdithSegmentedOption(value: "all", label: "All (5)")
                    ])

                    SectionHeader("Buttons", uppercase: true)
                    VStack(spacing: DS.s2) {
                        Button("Approve once") {}
                            .buttonStyle(PrimaryAction())
                        Button {} label: {
                            LoadingLabel(title: "Approve once", loadingTitle: "Sending…", isLoading: true, loaderPose: .at(0.3))
                        }
                        .buttonStyle(PrimaryAction(isLoading: true))
                        .disabled(true)
                        Button("Approve once") {}
                            .buttonStyle(PrimaryAction())
                            .disabled(true)
                        HStack(spacing: DS.s2) {
                            Button("Deny") {}
                                .buttonStyle(DestructiveAction())
                            Button {} label: {
                                LoadingLabel(title: "Deny", loadingTitle: "Sending…", isLoading: true, tint: Theme.danger, loaderPose: .at(0.3))
                            }
                            .buttonStyle(DestructiveAction(isLoading: true))
                            .disabled(true)
                        }
                        HStack(spacing: DS.s2) {
                            Button("Secondary") {}
                                .buttonStyle(SecondaryAction())
                            Button("Disabled") {}
                                .buttonStyle(SecondaryAction())
                                .disabled(true)
                        }
                    }
                }
                .padding(.horizontal, DS.s5)
                .padding(.vertical, DS.s4)
            }
            .background(Theme.paper)
        }
    }

    private struct PrimitivesFeedbackGallery: View {
        var body: some View {
            ScrollView {
                VStack(alignment: .leading, spacing: DS.s5) {
                    SectionHeader("Loaders (live vs still)", uppercase: true)
                    SurfaceCard(padding: DS.s4) {
                        VStack(alignment: .leading, spacing: DS.s3) {
                            HStack(spacing: DS.s5) {
                                EdithPixelLoader(variant: .dots, size: .sm, pose: .at(0.3))
                                EdithPixelLoader(variant: .dots, size: .md, pose: .at(0.3))
                                EdithPixelLoader(variant: .dots, size: .lg, pose: .at(0.3))
                                Spacer()
                                EdithPixelLoader(variant: .dots, size: .sm, pose: .still)
                                EdithPixelLoader(variant: .dots, size: .md, pose: .still)
                                EdithPixelLoader(variant: .dots, size: .lg, pose: .still)
                            }
                            InsetDivider()
                            HStack(spacing: DS.s5) {
                                EdithPixelLoader(variant: .orbit, size: .sm, pose: .at(0.3))
                                EdithPixelLoader(variant: .orbit, size: .md, pose: .at(0.3))
                                EdithPixelLoader(variant: .orbit, size: .lg, pose: .at(0.3))
                                Spacer()
                                EdithPixelLoader(variant: .orbit, size: .sm, pose: .still)
                                EdithPixelLoader(variant: .orbit, size: .md, pose: .still)
                                EdithPixelLoader(variant: .orbit, size: .lg, pose: .still)
                            }
                            InsetDivider()
                            InlineLoader("Checking for requests…", pose: .at(0.3))
                        }
                    }

                    SectionHeader("Status pills", uppercase: true)
                    SurfaceCard(padding: DS.s4) {
                        VStack(alignment: .leading, spacing: DS.s2) {
                            HStack(spacing: DS.s2) {
                                ConnectionPill(state: .connected, paired: true)
                                ConnectionPill(state: .retrying, paired: true)
                            }
                            HStack(spacing: DS.s2) {
                                ConnectionPill(state: .offline, paired: false)
                                StatusPill(label: "Running", tone: .accent, pulsing: false, compact: true)
                                StatusPill(label: "Error", tone: .danger, compact: true)
                            }
                            HStack(spacing: DS.s2) {
                                StatusPill(label: "Needs review", tone: .warning, compact: true)
                                StatusPill(label: "Read-only", tone: .neutral, icon: "eye", dot: false, compact: true)
                            }
                        }
                    }

                    Notice(text: "Connection lost. Check your Mac.", icon: "circle-alert", tone: .danger, actionTitle: "Retry") {}

                    EmptyStateCard(
                        glyph: "link",
                        title: "Trying to reconnect",
                        message: "Keep your Mac online and confirm this phone in Edith.",
                        actionTitle: "Reconnect",
                        action: {},
                        isLoading: true
                    )
                }
                .padding(.horizontal, DS.s5)
                .padding(.vertical, DS.s4)
            }
            .background(Theme.paper)
        }
    }

    func testRenderPrimitivesControls() async throws {
        try await renderPair(PrimitivesControlsGallery(), baseName: "ds-controls")
    }

    func testRenderPrimitivesFeedback() async throws {
        try await renderPair(PrimitivesFeedbackGallery(), baseName: "ds-feedback")
    }

    // MARK: 3 & 4. FleetView

    func testRenderFleetPopulated() async throws {
        let gateway = try await makeSignedInGateway()
        let host = CapabilityTests.binding(caps: 31)
        let model = AppModel()
        model.installForTesting(
            gateway: gateway,
            hosts: [host],
            activeHost: host,
            requests: [try permissionRequest(), try questionRequest(), try readOnlyRequest()],
            hasLoadedRequests: true
        )
        model.relay.installForTesting(
            binding: host,
            state: .connected,
            sessions: [
                try makeNativeRpcSession(withGate: true),
                try makeLivePtySession(),
                try makeObservedSession(),
                try makeErrorSession()
            ]
        )
        let view = FleetView()
            .environmentObject(model)
            .environmentObject(model.relay)
            .environmentObject(model.notifications)
        try await renderPair(view, baseName: "fleet-populated")
        try await renderPair(view, baseName: "fleet-populated-375", size: Self.phone375)
    }

    func testRenderFleetCloudHost() async throws {
        let gateway = try await makeSignedInGateway()
        let host = HostBinding(
            deviceBytes: Data(repeating: 0xef, count: 16),
            hostID: "ani-cloud-1",
            label: "Ani’s iPhone",
            routingID: Data(repeating: 9, count: 32),
            hostEd25519: Data(repeating: 8, count: 32),
            hostX25519: Data(repeating: 7, count: 32),
            relayURL: URL(string: "wss://relay.invalid/ws"),
            lanURL: nil,
            capsMask: 31
        )
        let model = AppModel()
        model.installForTesting(
            gateway: gateway,
            hosts: [host],
            activeHost: host,
            hasLoadedRequests: true
        )
        model.relay.installForTesting(
            binding: host,
            state: .connected,
            sessions: [
                try makeNativeRpcSession(withGate: false),
                try makeLivePtySession()
            ]
        )
        let cloudCatalogJSON = """
        {"v":1,"host":"ani-cloud-1","hostKind":"cloud","hostOs":"linux","hostArch":"aarch64","uptimeSec":187200,"caps":31,"features":[],"agents":[{"id":"claude","label":"Claude Code","installed":true,"wrapped":true}],"repos":[]}
        """
        model.relay.ingestHostForTesting(SessionEnvelope(
            id: HostEvents.sessionID,
            epoch: 1,
            sequence: 1,
            body: ["Event": ["Output": ["Text": HostEvents.catalogPrefix + cloudCatalogJSON]]]
        ))
        let view = FleetView()
            .environmentObject(model)
            .environmentObject(model.relay)
            .environmentObject(model.notifications)
        try await renderPair(view, baseName: "fleet-cloud-host")
    }

    func testRenderFleetStates() async throws {
        let host = CapabilityTests.binding(caps: 31)

        // Onboarding (signed-out T3/Pi/Claude Welcome)
        let onboardingModel = AppModel()
        onboardingModel.installForTesting(gateway: try makeSignedOutGateway(), hosts: [], activeHost: nil, hasLoadedRequests: true)
        try await renderPair(
            FleetView()
                .environmentObject(onboardingModel)
                .environmentObject(onboardingModel.relay)
                .environmentObject(onboardingModel.notifications),
            baseName: "fleet-onboarding"
        )

        // Signed-in without a connected Mac yet
        let signedInUnpairedModel = AppModel()
        signedInUnpairedModel.installForTesting(gateway: try await makeSignedInGateway(), hosts: [], activeHost: nil, hasLoadedRequests: true)
        try await renderPair(
            FleetView()
                .environmentObject(signedInUnpairedModel)
                .environmentObject(signedInUnpairedModel.relay)
                .environmentObject(signedInUnpairedModel.notifications),
            baseName: "fleet-signed-in-unpaired"
        )

        // Unreachable Mac (formerly "Relay unavailable")
        let unavailableModel = AppModel()
        unavailableModel.installForTesting(gateway: try await makeSignedInGateway(), hosts: [host], activeHost: host, hasLoadedRequests: true)
        unavailableModel.relay.installForTesting(binding: host, state: .unavailable, sessions: [])
        try await renderPair(
            FleetView()
                .environmentObject(unavailableModel)
                .environmentObject(unavailableModel.relay)
                .environmentObject(unavailableModel.notifications),
            baseName: "fleet-unavailable"
        )

        // Universal Preview screen
        try await renderPair(
            NavigationStack { ExampleView() },
            baseName: "example-preview"
        )

        // Empty (connected, canSpawn)
        let emptyModel = AppModel()
        emptyModel.installForTesting(gateway: try await makeSignedInGateway(), hosts: [host], activeHost: host, hasLoadedRequests: true)
        emptyModel.relay.installForTesting(binding: host, state: .connected, sessions: [])
        try await renderPair(
            FleetView()
                .environmentObject(emptyModel)
                .environmentObject(emptyModel.relay)
                .environmentObject(emptyModel.notifications),
            baseName: "fleet-empty"
        )

        // Offline
        let offlineModel = AppModel()
        offlineModel.installForTesting(gateway: try await makeSignedInGateway(), hosts: [host], activeHost: host, hasLoadedRequests: true)
        offlineModel.relay.installForTesting(binding: host, state: .offline, sessions: [])
        try await renderPair(
            FleetView()
                .environmentObject(offlineModel)
                .environmentObject(offlineModel.relay)
                .environmentObject(offlineModel.notifications),
            baseName: "fleet-offline"
        )

        // Reconnecting
        let reconnectingModel = AppModel()
        reconnectingModel.installForTesting(gateway: try await makeSignedInGateway(), hosts: [host], activeHost: host, hasLoadedRequests: true)
        reconnectingModel.relay.installForTesting(binding: host, state: .retrying, sessions: [])
        try await renderPair(
            FleetView()
                .environmentObject(reconnectingModel)
                .environmentObject(reconnectingModel.relay)
                .environmentObject(reconnectingModel.notifications),
            baseName: "fleet-reconnecting"
        )

        // Error
        let errorModel = AppModel()
        errorModel.installForTesting(
            gateway: try await makeSignedInGateway(),
            hosts: [host],
            activeHost: host,
            refreshError: "Couldn’t reach the gateway.",
            hasLoadedRequests: false
        )
        errorModel.relay.installForTesting(binding: host, state: .connected, sessions: [])
        try await renderPair(
            FleetView()
                .environmentObject(errorModel)
                .environmentObject(errorModel.relay)
                .environmentObject(errorModel.notifications),
            baseName: "fleet-error"
        )
    }

    // MARK: 5, 6 & 7. SessionDetailView & TerminalView

    func testRenderSessionLive() async throws {
        let host = CapabilityTests.binding(caps: 31)
        let session = try makeLivePtySession()
        let model = AppModel()
        model.installForTesting(gateway: try await makeSignedInGateway(), hosts: [host], activeHost: host, hasLoadedRequests: true)
        model.relay.installForTesting(binding: host, state: .connected, sessions: [session])
        let view = NavigationStack {
            SessionDetailView(id: session.id, epoch: session.epoch)
        }
        .environmentObject(model)
        .environmentObject(model.relay)
        .environmentObject(model.notifications)
        try await renderPair(view, baseName: "session-live")
        try await renderPair(view, baseName: "session-live-375", size: Self.phone375)
    }

    func testRenderSessionReadOnly() async throws {
        let host = CapabilityTests.binding(caps: 7) // no PTY_WRITE
        let session = try makeLivePtySession(readOnly: true)
        let model = AppModel()
        model.installForTesting(gateway: try await makeSignedInGateway(), hosts: [host], activeHost: host, hasLoadedRequests: true)
        model.relay.installForTesting(binding: host, state: .connected, sessions: [session])
        let readOnlyView = NavigationStack {
            SessionDetailView(id: session.id, epoch: session.epoch)
        }
        .environmentObject(model)
        .environmentObject(model.relay)
        .environmentObject(model.notifications)
        try await renderPair(readOnlyView, baseName: "session-readonly")

        // Size-locked terminal header state
        let screen = try Self.demoScreen()
        let sizeLockedView = NavigationStack {
            VStack(alignment: .leading, spacing: DS.s3) {
                HStack(spacing: DS.s2) {
                    StatusPill(label: "Running", tone: .accent, pulsing: false, compact: true)
                    StatusPill(label: "Live terminal", tone: .neutral, icon: "terminal", dot: false, compact: true)
                    Spacer(minLength: DS.s1)
                    Text("Studio · engram")
                        .font(Theme.meta)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                }
                .frame(minHeight: 28)
                .padding(.horizontal, DS.s1)

                TerminalView(screen: screen, cursor: .writable, sizeLocked: true)
                    .frame(maxHeight: .infinity)
            }
            .padding(.horizontal, DS.s3)
            .padding(.vertical, DS.s2)
            .background(Theme.paper)
            .navigationTitle("Claude Code")
            .navigationBarTitleDisplayMode(.inline)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(spacing: 0) {
                    InsetDivider(color: Theme.line)
                    QuickKeyPad(enabled: true) { _ in }
                    SteerBar(title: "Type in terminal", enabled: true, terminal: true) { _ in true }
                }
                .background(.regularMaterial)
            }
        }
        try await renderPair(sizeLockedView, baseName: "session-size-locked")
    }

    func testRenderSessionObserved() async throws {
        let host = CapabilityTests.binding(caps: 31)
        let session = try makeObservedSession()
        let model = AppModel()
        model.installForTesting(gateway: try await makeSignedInGateway(), hosts: [host], activeHost: host, hasLoadedRequests: true)
        model.relay.installForTesting(binding: host, state: .connected, sessions: [session])
        let observedView = NavigationStack {
            SessionDetailView(id: session.id, epoch: session.epoch)
        }
        .environmentObject(model)
        .environmentObject(model.relay)
        .environmentObject(model.notifications)
        try await renderPair(observedView, baseName: "session-observed")

        // Reconnecting state (session temporarily cleared during drop)
        let reconModel = AppModel()
        reconModel.installForTesting(gateway: try await makeSignedInGateway(), hosts: [host], activeHost: host, hasLoadedRequests: true)
        reconModel.relay.installForTesting(binding: host, state: .retrying, sessions: [])
        let reconnectingView = NavigationStack {
            SessionDetailView(id: "obs1", epoch: 3)
        }
        .environmentObject(reconModel)
        .environmentObject(reconModel.relay)
        .environmentObject(reconModel.notifications)
        try await renderPair(reconnectingView, baseName: "session-reconnecting")
    }

    // MARK: 8. SteerBar States

    func testRenderSteerBarStates() async throws {
        let gallery = ScrollView {
            VStack(alignment: .leading, spacing: DS.s4) {
                SectionHeader("Idle", uppercase: true).padding(.horizontal, DS.s5)
                SteerBar(title: "Send instructions", enabled: true) { _ in true }

                SectionHeader("Typed", uppercase: true).padding(.horizontal, DS.s5)
                SteerBar(title: "Send instructions", enabled: true, initialDraft: "Run the snapshot tests again") { _ in true }

                SectionHeader("Sending (same height as idle)", uppercase: true).padding(.horizontal, DS.s5)
                SteerBar(title: "Send instructions", enabled: true, initialDraft: "Run the snapshot tests again", previewSending: true) { _ in true }

                SectionHeader("Over character limit", uppercase: true).padding(.horizontal, DS.s5)
                SteerBar(title: "Send instructions", enabled: true, initialDraft: String(repeating: "a", count: 1042)) { _ in true }

                SectionHeader("Terminal multi-line issue", uppercase: true).padding(.horizontal, DS.s5)
                SteerBar(title: "Type in terminal", enabled: true, terminal: true, initialDraft: "git status\ngit diff") { _ in true }
            }
            .padding(.vertical, DS.s4)
        }
        .background(Theme.paper)
        try await renderPair(gallery, baseName: "steerbar-states")
    }

    // MARK: 9, 10, 11 & 12. DecisionViews

    func testRenderInbox() async throws {
        let host = CapabilityTests.binding(caps: 31)
        let model = AppModel()
        model.installForTesting(
            gateway: try await makeSignedInGateway(),
            hosts: [host],
            activeHost: host,
            requests: [try permissionRequest(), try questionRequest(), try readOnlyRequest()],
            hasLoadedRequests: true
        )
        model.relay.installForTesting(binding: host, state: .connected, sessions: [try makeNativeRpcSession()])

        try await renderPair(
            NavigationStack { AttentionInboxView(initialFilter: .actionable) }
                .environmentObject(model)
                .environmentObject(model.relay),
            baseName: "inbox-actionable"
        )
        try await renderPair(
            NavigationStack { AttentionInboxView(initialFilter: .all) }
                .environmentObject(model)
                .environmentObject(model.relay),
            baseName: "inbox-all"
        )

        let emptyModel = AppModel()
        emptyModel.installForTesting(gateway: try await makeSignedInGateway(), hosts: [host], activeHost: host, requests: [], hasLoadedRequests: true)
        try await renderPair(
            NavigationStack { AttentionInboxView(initialFilter: .actionable) }
                .environmentObject(emptyModel)
                .environmentObject(emptyModel.relay),
            baseName: "inbox-empty"
        )

        let errModel = AppModel()
        errModel.installForTesting(
            gateway: try await makeSignedInGateway(),
            hosts: [host],
            activeHost: host,
            requests: [],
            refreshError: "Couldn’t load inbox requests.",
            hasLoadedRequests: false
        )
        try await renderPair(
            NavigationStack { AttentionInboxView(initialFilter: .actionable) }
                .environmentObject(errModel)
                .environmentObject(errModel.relay),
            baseName: "inbox-error"
        )
    }

    func testRenderGateReview() async throws {
        let host = CapabilityTests.binding(caps: 31)
        let session = try makeNativeRpcSession()
        let gate = try XCTUnwrap(session.gates.first)
        let expiredGate = try makeGate(expired: true)
        let model = AppModel()
        model.installForTesting(gateway: try await makeSignedInGateway(), hosts: [host], activeHost: host, hasLoadedRequests: true)
        model.relay.installForTesting(binding: host, state: .connected, sessions: [session])

        func wrap(_ review: GateReview) -> some View {
            NavigationStack {
                ScrollView {
                    review
                        .padding(.horizontal, DS.s5)
                        .padding(.vertical, DS.s4)
                }
                .background(Theme.paper)
                .navigationTitle("Review request")
                .navigationBarTitleDisplayMode(.inline)
            }
            .environmentObject(model)
            .environmentObject(model.relay)
        }

        try await renderPair(wrap(GateReview(session: session, gate: gate, initialSendState: .idle)), baseName: "gate-pending")
        try await renderPair(wrap(GateReview(session: session, gate: gate, initialSendState: .sending)), baseName: "gate-sending")
        try await renderPair(
            wrap(GateReview(session: session, gate: gate, initialSendState: .unconfirmed("Delivery unconfirmed. Check the session on your Mac before responding again."))),
            baseName: "gate-failed"
        )
        try await renderPair(wrap(GateReview(session: session, gate: expiredGate, initialSendState: .idle)), baseName: "gate-expired")
    }

    func testRenderNativeReview() async throws {
        let host = CapabilityTests.binding(caps: 31)
        let model = AppModel()
        model.installForTesting(gateway: try await makeSignedInGateway(), hosts: [host], activeHost: host, hasLoadedRequests: true)

        func wrap(_ request: AttentionRequest) -> some View {
            NavigationStack {
                ScrollView {
                    NativeReview(request: request)
                        .padding(.horizontal, DS.s5)
                        .padding(.vertical, DS.s4)
                }
                .background(Theme.paper)
                .navigationTitle("Review request")
                .navigationBarTitleDisplayMode(.inline)
            }
            .environmentObject(model)
            .environmentObject(model.relay)
        }

        try await renderPair(wrap(try permissionRequest()), baseName: "native-permission")
        try await renderPair(wrap(try questionRequest()), baseName: "native-question")
        try await renderPair(wrap(try readOnlyRequest()), baseName: "native-readonly")
        try await renderPair(wrap(try resolvedRequest()), baseName: "native-resolved")
    }

    func testRenderDecisionLargeType() async throws {
        let host = CapabilityTests.binding(caps: 31)
        let session = try makeNativeRpcSession()
        let gate = try XCTUnwrap(session.gates.first)
        let model = AppModel()
        model.installForTesting(gateway: try await makeSignedInGateway(), hosts: [host], activeHost: host, hasLoadedRequests: true)
        model.relay.installForTesting(binding: host, state: .connected, sessions: [session])
        let view = NavigationStack {
            ScrollView {
                GateReview(session: session, gate: gate)
                    .padding(.horizontal, DS.s5)
                    .padding(.vertical, DS.s4)
            }
            .background(Theme.paper)
            .navigationTitle("Review request")
            .navigationBarTitleDisplayMode(.inline)
        }
        .environmentObject(model)
        .environmentObject(model.relay)
        .environment(\.dynamicTypeSize, .accessibility2)
        try await renderPair(view, baseName: "gate-pending-375-ax2", size: Self.phone375)
    }

    // MARK: 13. SpawnSessionSheet

    private struct SpawnComposite: View {
        let catalog: HostCatalog?
        let phase: SpawnSessionCoordinator.Phase
        @State var agentID: String? = "claude"
        @State var directory: SpawnDirectoryChoice? = .repo("0123456789abcdef")
        @State var custom = ""
        @State var prompt = "Fix the failing SpawnFlowTests timeout test"

        var body: some View {
            NavigationStack {
                SpawnSessionForm(
                    catalog: catalog,
                    catalogTimedOut: false,
                    allowed: true,
                    canTypePrompt: true,
                    phase: phase,
                    agentID: $agentID,
                    directory: $directory,
                    customPath: $custom,
                    prompt: $prompt
                )
                .navigationTitle("New session")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") {}.foregroundStyle(Theme.ink) }
                }
            }
        }
    }

    func testRenderSpawnSheetLightAndDark() async throws {
        let catalog = Self.demoCatalog(extraRepos: true)
        try await renderPair(SpawnComposite(catalog: catalog, phase: .idle), baseName: "spawn-sheet")
        try await renderPair(SpawnComposite(catalog: nil, phase: .idle), baseName: "spawn-loading")
        try await renderPair(SpawnComposite(catalog: catalog, phase: .submitting(commandID: "01")), baseName: "spawn-starting")
        try await renderPair(SpawnComposite(catalog: catalog, phase: .failed(.repoNotAllowed)), baseName: "spawn-error")
        try await renderPair(SpawnComposite(catalog: catalog, phase: .idle), baseName: "spawn-sheet-375", size: Self.phone375)
    }

    // MARK: 14. SettingsView

    func testRenderSettings() async throws {
        let host = HostBinding(
            deviceBytes: Data(repeating: 0xab, count: 16),
            hostID: "Mac Studio",
            label: "Ani’s iPhone",
            routingID: Data(repeating: 1, count: 32),
            hostEd25519: Data(repeating: 2, count: 32),
            hostX25519: Data(repeating: 3, count: 32),
            relayURL: URL(string: "wss://relay.invalid/ws"),
            lanURL: nil,
            capsMask: 31
        )
        let secondHost = HostBinding(
            deviceBytes: Data(repeating: 0xcd, count: 16),
            hostID: "MacBook Pro",
            label: "Ani’s iPhone",
            routingID: Data(repeating: 2, count: 32),
            hostEd25519: Data(repeating: 4, count: 32),
            hostX25519: Data(repeating: 5, count: 32),
            relayURL: URL(string: "wss://relay.invalid/ws"),
            lanURL: nil,
            capsMask: 7
        )
        let signedInModel = AppModel()
        signedInModel.installForTesting(
            gateway: try await makeSignedInGateway(),
            hosts: [host, secondHost],
            activeHost: host,
            hasLoadedRequests: true
        )
        signedInModel.notifications.installForTesting(authorizationStatus: .authorized, pushRegistered: true)
        let signedInView = SettingsView()
            .environmentObject(signedInModel)
            .environmentObject(signedInModel.notifications)
        try await renderPair(signedInView, baseName: "settings-signed-in")
        try await renderPair(signedInView, baseName: "settings-375", size: Self.phone375)

        let signedOutModel = AppModel()
        signedOutModel.installForTesting(gateway: try makeSignedOutGateway(), hosts: [], activeHost: nil, hasLoadedRequests: true)
        signedOutModel.notifications.installForTesting(authorizationStatus: .notDetermined, pushRegistered: false)
        try await renderPair(
            SettingsView()
                .environmentObject(signedOutModel)
                .environmentObject(signedOutModel.notifications),
            baseName: "settings-signed-out"
        )
    }

    // MARK: 15. SignInView

    private struct SignInComposite: View {
        let step: SignInForm.Step
        @State var email: String
        @State var code: String
        let problem: String?

        var body: some View {
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: DS.s5) {
                        SignInForm(
                            step: step,
                            sentToEmail: step == .code ? email : nil,
                            email: $email,
                            code: $code,
                            busy: nil,
                            problem: problem
                        )
                    }
                    .padding(.horizontal, DS.s5)
                    .padding(.vertical, DS.s4)
                }
                .background(Theme.paper.ignoresSafeArea())
                .navigationTitle("Sign in")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") {} }
                }
            }
        }
    }

    func testRenderSignIn() async throws {
        try await renderPair(
            SignInComposite(step: .email, email: "ani@engram.computer", code: "", problem: nil),
            baseName: "signin-email"
        )
        try await renderPair(
            SignInComposite(step: .code, email: "ani@engram.computer", code: "48", problem: nil),
            baseName: "signin-code"
        )
        try await renderPair(
            SignInComposite(step: .code, email: "ani@engram.computer", code: "", problem: "Code invalid or expired. Resend for a new one."),
            baseName: "signin-error"
        )
    }

    // MARK: 16. PairDeviceView

    func testRenderPairing() async throws {
        let model = AppModel()
        model.installForTesting(gateway: try makeSignedOutGateway(), hosts: [], activeHost: nil, hasLoadedRequests: true)

        try await renderPair(
            PairDeviceView().environmentObject(model),
            baseName: "pair-default"
        )
        try await renderPair(
            NavigationStack {
                PairingStatusCard(
                    title: "Confirm on your Mac",
                    subtitle: "Choose Confirm pairing in Edith.",
                    metadata: [("Computer", "Mac Studio")],
                    icon: "link",
                    tone: .accent,
                    showSpinner: true,
                    loaderText: "Waiting for Mac confirmation…"
                )
                .navigationTitle("Code accepted")
                .navigationBarTitleDisplayMode(.inline)
            },
            baseName: "pair-waiting"
        )
        try await renderPair(
            NavigationStack {
                PairingStatusCard(
                    title: "Confirm on your Mac",
                    subtitle: "Check the name, then choose Confirm pairing.",
                    metadata: [("Computer", "Mac Studio"), ("This iPhone", "Ani’s iPhone")],
                    statusLabel: "Code accepted",
                    icon: "link",
                    tone: .success
                )
                .navigationTitle("Code accepted")
                .navigationBarTitleDisplayMode(.inline)
            },
            baseName: "pair-accepted"
        )
        try await renderPair(
            PairDeviceView(initialCode: "https://example.com/no-code").environmentObject(model),
            baseName: "pair-error"
        )
    }

    // MARK: 17. QRScannerView

    private struct ScannerManualComposite: View {
        @State var code = ""
        @FocusState var focused: Bool

        var body: some View {
            NavigationStack {
                QRManualEntryView(code: $code, busy: false, codeFocused: $focused, onConnect: {}, onScanQR: {})
                    .navigationTitle("Enter pairing code")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("Cancel") {} }
                    }
            }
        }
    }

    func testRenderScanner() async throws {
        let overlay = ZStack {
            LinearGradient(
                colors: [Color(white: 0.36), Color(white: 0.50)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
            .ignoresSafeArea()
            QRViewfinderChrome(onManualEntry: {}, onClose: {})
        }
        try await renderPair(overlay, baseName: "scanner-overlay")

        let denied = NavigationStack {
            QRFallbackCard(
                title: "Camera access needed",
                message: "Allow camera access, or enter the code.",
                showSettings: true,
                onManualEntry: {}
            )
            .navigationTitle("Scan QR code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") {} }
            }
        }
        try await renderPair(denied, baseName: "scanner-denied")

        try await renderPair(ScannerManualComposite(), baseName: "scanner-manual")
    }

    // MARK: 18. NativeRpc Transcript View

    func testRenderTranscriptNativeRpc() async throws {
        let host = CapabilityTests.binding(caps: 31)
        var session = try makeNativeRpcSession(id: "rpc-tx", withGate: true)
        session.label = "Claude Code"
        session.repo = "engram"
        session.transcriptCursor = 4096
        session.transcript = [
            TranscriptItem(
                id: "t-sys",
                role: .system,
                body: "Connected to live transcript stream",
                timestampMS: 1_700_000_000_000
            ),
            TranscriptItem(
                id: "t-user",
                role: .user,
                body: "Check why `cargo test -p edith-proto` fails on the batch bounds check.",
                timestampMS: 1_700_000_000_050
            ),
            TranscriptItem(
                id: "t-think",
                role: .thinking,
                title: "Thinking",
                body: "Inspecting TranscriptExt::validate for duplicate IDs and body length checks.",
                timestampMS: 1_700_000_000_100
            ),
            TranscriptItem(
                id: "t-asst",
                role: .assistant,
                body: "I found the issue in `wire.rs` — let me run the targeted test first and show the patch.",
                timestampMS: 1_700_000_000_150
            ),
            TranscriptItem(
                id: "t-tool-use",
                role: .toolUse,
                title: "Bash",
                body: "cargo test -p edith-proto transcript_ext",
                timestampMS: 1_700_000_000_200
            ),
            TranscriptItem(
                id: "t-tool-ok",
                role: .toolResult,
                title: "Read wire.rs",
                body: (1...10).map { "line \($0): fn validate_batch(entries: &[TranscriptEntry]) -> Result<(), WireError>" }.joined(separator: "\n"),
                timestampMS: 1_700_000_000_250
            ),
            TranscriptItem(
                id: "t-tool-err",
                role: .toolResult,
                title: "Bash",
                body: "error[E0308]: mismatched types\nexpected u64, found i64",
                isError: true,
                timestampMS: 1_700_000_000_300
            ),
            TranscriptItem(
                id: "t-diff",
                role: .diff,
                title: "crates/edith-proto/src/wire.rs",
                body: """
                @@ -275,3 +275,3 @@
                -if batch.entries.len() >= MAX_TRANSCRIPT_BATCH {
                +if batch.entries.len() > MAX_TRANSCRIPT_BATCH {
                     return Err(WireError::InvalidTranscript);
                """,
                timestampMS: 1_700_000_000_350
            )
        ]

        let model = AppModel()
        model.installForTesting(gateway: try await makeSignedInGateway(), hosts: [host], activeHost: host, hasLoadedRequests: true)
        model.relay.installForTesting(binding: host, state: .connected, sessions: [session])

        let view = NavigationStack {
            SessionDetailView(id: session.id, epoch: session.epoch)
        }
        .environmentObject(model)
        .environmentObject(model.relay)
        .environmentObject(model.notifications)

        // Taller canvas so the full mix of cards including the diff renders cleanly in one visual pass.
        try await renderPair(view, baseName: "transcript-native-rpc", size: CGSize(width: 393, height: 1860))
    }

    // MARK: Phase 3 — Visual Surfaces (Tag 10)

    func testRenderSurfaceDiffReview() async throws {
        let host = CapabilityTests.binding(caps: 31)
        var session = try makeLivePtySession(id: "pty-surf", label: "Claude Code")
        session.repo = "engram"
        session.surfaces = [
            SurfaceDoc(
                surfaceID: "diff-review-1",
                rev: 4,
                title: "Review visual surface patch",
                subtitle: "Adds declarative tag-10 rendering on iOS",
                kind: .diffReview,
                blocks: [
                    .markdown(text: "Implemented `SurfaceView` with **native** Edith primitives and zero HTML execution."),
                    .metrics(items: [
                        SurfaceMetric(label: "Files", value: "5", tone: .neutral),
                        SurfaceMetric(label: "Added", value: "+418", tone: .success),
                        SurfaceMetric(label: "Warnings", value: "0", tone: .accent)
                    ]),
                    .keyValue(rows: [
                        SurfaceKeyValue(key: "Branch", value: "feat/phase3-visual-surfaces"),
                        SurfaceKeyValue(key: "Profile", value: "RichMobile · tag 10")
                    ]),
                    .diff(
                        path: "Sources/Network/EdithRelaySession.swift",
                        additions: 2,
                        deletions: 1,
                        hunk: """
                        @@ -234,3 +234,4 @@
                        -return body?["Event"] != nil || body?["Terminal"] != nil ? .session : .ignore
                        +return body?["Event"] != nil || body?["Terminal"] != nil
                        +    || body?["Transcript"] != nil || body?["Surface"] != nil ? .session : .ignore
                        """
                    ),
                    .code(language: "swift", text: "relay.permits(.surfaceInteract(...), in: session)"),
                    .progress(label: "Verification", current: 3, total: 4)
                ],
                actions: [
                    SurfaceAction(id: "revise", label: "Request changes", style: .secondary, requiresConfirm: false),
                    SurfaceAction(id: "apply", label: "Approve patch", style: .primary, requiresConfirm: false)
                ],
                timestampMS: 1_700_000_000_500
            )
        ]

        let model = AppModel()
        model.installForTesting(gateway: try await makeSignedInGateway(), hosts: [host], activeHost: host, hasLoadedRequests: true)
        model.relay.installForTesting(binding: host, state: .connected, sessions: [session])

        let view = NavigationStack {
            SessionDetailView(id: session.id, epoch: session.epoch, initialTerminalPane: .surface)
        }
        .environmentObject(model)
        .environmentObject(model.relay)
        .environmentObject(model.notifications)

        try await renderPair(view, baseName: "surface-diff-review", size: CGSize(width: 393, height: 1080))
    }

    func testRenderSurfaceDecision() async throws {
        let decisionDoc = SurfaceDoc(
            surfaceID: "decision-1",
            rev: 2,
            title: "Choose rollout strategy",
            subtitle: "Applies to gateway and relay workers",
            kind: .decision,
            blocks: [
                .notice(tone: .warning, text: "Staging rollout is recommended before promoting to production."),
                .choices(
                    groupID: "rollout",
                    prompt: "Target environment",
                    multi: false,
                    options: [
                        SurfaceChoice(id: "staging", label: "Staging first", description: "Canary 10% traffic for 30 minutes"),
                        SurfaceChoice(id: "prod", label: "Direct to production", description: "Skips staging soak window")
                    ]
                ),
                .checklist(
                    groupID: "preflight",
                    items: [
                        SurfaceChecklistItem(id: "tests", label: "Swift unit tests green", checked: true),
                        SurfaceChecklistItem(id: "snapshots", label: "Light & Dark snapshots inspected", checked: true),
                        SurfaceChecklistItem(id: "rollback", label: "Rollback tag recorded", checked: false)
                    ]
                ),
                .timeline(steps: [
                    SurfaceTimelineStep(label: "Build EdithMobileFFI", detail: "arm64 + simulator", status: .done),
                    SurfaceTimelineStep(label: "Awaiting rollout choice", detail: "Requires decision", status: .active),
                    SurfaceTimelineStep(label: "Publish release", detail: nil, status: .pending)
                ])
            ],
            actions: [
                SurfaceAction(id: "abort", label: "Abort", style: .destructive, requiresConfirm: true),
                SurfaceAction(id: "confirm", label: "Confirm rollout", style: .primary, requiresConfirm: false)
            ],
            timestampMS: 1_700_000_000_600
        )

        let view = NavigationStack {
            ScrollView {
                SurfaceView(
                    doc: decisionDoc,
                    canInteract: true,
                    initialChoices: ["rollout": ["staging"]]
                ) { _, _, _ in true }
                .padding(.horizontal, DS.s4)
                .padding(.vertical, DS.s4)
            }
            .background(Theme.paper)
            .navigationTitle("Claude Code")
            .navigationBarTitleDisplayMode(.inline)
        }

        try await renderPair(view, baseName: "surface-decision", size: CGSize(width: 393, height: 960))
    }

    func testRichMarkdownAllPermutationsSnapshots() async throws {
        let sample = """
        ### Verification & Deploy Status
        - **Tests:** passed (`cargo test --workspace`, 129/129 iOS simulator)
        - **Local Mac:** ok on `cd10ab0` (`crates/engramd/src/transcript_watch.rs`)
        - **Cloud Run:** pending `gcloud auth login`

        > [!NOTE] Deterministic markdown parsing renders instantly with zero external calls.

        - [x] Filter Claude background spare workers
        - [ ] Pair desktop browser

        | Surface | State | Checks |
        | --- | :---: | ---: |
        | Web | Passed | 62 |
        | iOS | Passed | 129 |

        ```swift
        discoverAntigravityTranscript(home, sid)
        ```
        """

        let view = NavigationStack {
            ScrollView {
                SurfaceCard(
                    background: Theme.surface,
                    borderColor: Theme.line,
                    cornerRadius: DS.rCard,
                    padding: DS.s4
                ) {
                    RichMarkdownView(
                        sample,
                        presentation: MessagePresentation(
                            source: "jev",
                            model: "jev-latest",
                            layout: .statusReport,
                            label: "Status report",
                            tone: .success,
                            needsUserAction: true
                        )
                    )
                }
                .padding(.horizontal, DS.s4)
                .padding(.vertical, DS.s4)
            }
            .background(Theme.paper)
            .navigationTitle("Antigravity")
            .navigationBarTitleDisplayMode(.inline)
        }

        try await renderPair(view, baseName: "rich-markdown-permutations", size: CGSize(width: 393, height: 920))
    }

    func testRenderMarkdownHeadlineAndLongRepoFleet() async throws {
        let gateway = try await makeSignedInGateway()
        let host = CapabilityTests.binding(caps: 31)
        let model = AppModel()

        var commerce = try makeNativeRpcSession(id: "cc-commerce", withGate: false)
        commerce.label = "Claude Code"
        commerce.repo = "commerce"
        commerce.status = "WaitingQuestion"
        commerce.gates = [try makeGate(
            kind: "Question",
            summary: #"**Next:** follow-up questions (so "make that 3" works after "buy 2`...`)"#
        )]

        var longRepo = try makeNativeRpcSession(id: "cc-pipeline", withGate: false)
        longRepo.label = "Claude Code"
        longRepo.repo = "v2-home-signal-pipeline"
        longRepo.status = "Running"

        var idle = try makeNativeRpcSession(id: "cc-idle", withGate: false)
        idle.label = "Claude Code"
        idle.repo = "inference"
        idle.status = "Idle"

        model.installForTesting(
            gateway: gateway,
            hosts: [host],
            activeHost: host,
            requests: [],
            hasLoadedRequests: true
        )
        model.relay.installForTesting(
            binding: host,
            state: .connected,
            sessions: [commerce, longRepo, idle]
        )

        let fleet = FleetView()
            .environmentObject(model)
            .environmentObject(model.relay)
            .environmentObject(model.notifications)
        try await renderPair(fleet, baseName: "fleet-markdown-long-repo")

        let mdGate = try makeGate(
            kind: "Question",
            summary: """
            Stop · ### Plan
            - **Status:** ready (`cd10ab0`)
            - **Action:** deploy after review

            ```bash
            cargo test --workspace
            ```
            """
        )
        var gateSession = try makeNativeRpcSession(id: "cc-gate", withGate: false)
        gateSession.label = "Claude Code"
        gateSession.gates = [mdGate]
        let gateModel = AppModel()
        gateModel.installForTesting(gateway: gateway, hosts: [host], activeHost: host, hasLoadedRequests: true)
        gateModel.relay.installForTesting(binding: host, state: .connected, sessions: [gateSession])

        let gateView = NavigationStack {
            ScrollView {
                GateReview(session: gateSession, gate: mdGate, initialSendState: .idle)
                    .padding(.horizontal, DS.s5)
                    .padding(.vertical, DS.s4)
            }
            .background(Theme.paper)
            .navigationTitle("Claude Code")
            .navigationBarTitleDisplayMode(.inline)
        }
        .environmentObject(gateModel)
        .environmentObject(gateModel.relay)
        try await renderPair(gateView, baseName: "gate-markdown-prose", size: CGSize(width: 393, height: 760))
    }

    // MARK: Multi-Host Switcher & Cloud Host Sheet

    func testRenderFleetMultiHost() async throws {
        let gateway = try await makeSignedInGateway()
        let macHost = HostBinding(
            deviceBytes: Data(repeating: 0x11, count: 16),
            hostID: "mac-studio",
            label: "Ani’s iPhone",
            routingID: Data(repeating: 1, count: 32),
            hostEd25519: Data(repeating: 2, count: 32),
            hostX25519: Data(repeating: 3, count: 32),
            relayURL: URL(string: "wss://relay.invalid/ws"),
            lanURL: nil,
            capsMask: 31
        )
        let linuxHost = HostBinding(
            deviceBytes: Data(repeating: 0x22, count: 16),
            hostID: "build-linux-1",
            label: "Ani’s iPhone",
            routingID: Data(repeating: 4, count: 32),
            hostEd25519: Data(repeating: 5, count: 32),
            hostX25519: Data(repeating: 6, count: 32),
            relayURL: URL(string: "wss://relay.invalid/ws"),
            lanURL: nil,
            capsMask: 15
        )
        let cloudHost = HostBinding(
            deviceBytes: Data(repeating: 0x33, count: 16),
            hostID: "cloud-dev-1",
            label: "Ani’s iPhone",
            routingID: Data(repeating: 7, count: 32),
            hostEd25519: Data(repeating: 8, count: 32),
            hostX25519: Data(repeating: 9, count: 32),
            relayURL: URL(string: "wss://relay.invalid/ws"),
            lanURL: nil,
            capsMask: 31
        )
        let model = AppModel()
        model.installForTesting(
            gateway: gateway,
            hosts: [macHost, linuxHost, cloudHost],
            activeHost: macHost,
            requests: [try permissionRequest()],
            hasLoadedRequests: true,
            cloudHosts: [
                CloudHostRecord(
                    id: "ch_linux",
                    label: "Build Linux",
                    provider: "ssh_linux",
                    status: "running",
                    hostId: "build-linux-1"
                ),
                CloudHostRecord(
                    id: "ch_cloud",
                    label: "Cloud Dev",
                    provider: "cloudrun",
                    status: "running",
                    region: "us-central1",
                    hostId: "cloud-dev-1"
                )
            ],
            cloudHostsRunnerConfigured: true
        )
        model.relay.installForTesting(
            binding: macHost,
            state: .connected,
            sessions: [
                try makeNativeRpcSession(withGate: true),
                try makeLivePtySession()
            ]
        )
        let view = FleetView()
            .environmentObject(model)
            .environmentObject(model.relay)
            .environmentObject(model.notifications)
        try await renderPair(view, baseName: "fleet-multihost")
    }

    func testRenderCloudHostSheet() async throws {
        let gateway = try await makeSignedInGateway()
        let model = AppModel()
        model.installForTesting(
            gateway: gateway,
            hosts: [],
            activeHost: nil,
            hasLoadedRequests: true,
            cloudHosts: [
                CloudHostRecord(
                    id: "ch_run_1",
                    label: "Dev Cloud 1",
                    provider: "cloudrun",
                    status: "running",
                    region: "us-central1",
                    repoUrl: "https://github.com/ani/engram",
                    hostId: "cloud-dev-1",
                    provisioningMode: "runner"
                ),
                CloudHostRecord(
                    id: "ch_manual_1",
                    label: "Sandbox Docker",
                    provider: "cloudrun",
                    status: "stopped",
                    region: "us-west1",
                    provisioningMode: "manual_docker",
                    instructions: "docker run -d --name edith-host -e ENGRAM_RELAY_URL=wss://engram.ani.computer/ws ghcr.io/ani/edith-host:latest"
                )
            ],
            cloudHostsRunnerConfigured: false
        )
        let view = CloudHostSheet(skipInitialRefresh: true)
            .environmentObject(model)
        try await renderPair(view, baseName: "cloud-host-sheet", size: CGSize(width: 393, height: 1380))
    }

    func testRenderHandoffSheet() async throws {
        let gateway = try await makeSignedInGateway()
        let macHost = HostBinding(
            deviceBytes: Data(repeating: 0x11, count: 16),
            hostID: "mac-studio",
            label: "Ani’s iPhone",
            routingID: Data(repeating: 1, count: 32),
            hostEd25519: Data(repeating: 2, count: 32),
            hostX25519: Data(repeating: 3, count: 32),
            relayURL: URL(string: "wss://relay.invalid/ws"),
            lanURL: nil,
            capsMask: 31
        )
        let linuxHost = HostBinding(
            deviceBytes: Data(repeating: 0x22, count: 16),
            hostID: "build-linux-1",
            label: "Ani’s iPhone",
            routingID: Data(repeating: 4, count: 32),
            hostEd25519: Data(repeating: 5, count: 32),
            hostX25519: Data(repeating: 6, count: 32),
            relayURL: URL(string: "wss://relay.invalid/ws"),
            lanURL: nil,
            capsMask: 15
        )
        let cloudHost = HostBinding(
            deviceBytes: Data(repeating: 0x33, count: 16),
            hostID: "cloud-dev-1",
            label: "Ani’s iPhone",
            routingID: Data(repeating: 7, count: 32),
            hostEd25519: Data(repeating: 8, count: 32),
            hostX25519: Data(repeating: 9, count: 32),
            relayURL: URL(string: "wss://relay.invalid/ws"),
            lanURL: nil,
            capsMask: 31
        )
        let model = AppModel()
        model.installForTesting(
            gateway: gateway,
            hosts: [macHost, linuxHost, cloudHost],
            activeHost: macHost,
            hasLoadedRequests: true,
            cloudHosts: [
                CloudHostRecord(
                    id: "ch_linux",
                    label: "Build Linux",
                    provider: "ssh_linux",
                    status: "running",
                    hostId: "build-linux-1"
                ),
                CloudHostRecord(
                    id: "ch_cloud",
                    label: "Cloud Dev",
                    provider: "cloudrun",
                    status: "running",
                    region: "us-central1",
                    hostId: "cloud-dev-1"
                )
            ],
            cloudHostsRunnerConfigured: true
        )
        var session = try makeLivePtySession(id: "pty-handoff", label: "Claude Code")
        session.repo = "engram"
        model.relay.installForTesting(
            binding: macHost,
            state: .connected,
            sessions: [session]
        )
        let view = HandoffSheet(
            session: session,
            initialTargetHostID: "cloud-dev-1",
            initialSummary: "Continue running the full release packaging checks on the cloud runner.",
            skipInitialRefresh: true
        )
        .environmentObject(model)
        .environmentObject(model.relay)
        try await renderPair(view, baseName: "handoff-sheet", size: CGSize(width: 393, height: 852))
    }

    func testActiveHandoffBannerAndDecoding() async throws {
        // sourceSessionId is nullable in gateway responses (e.g., Mac sleep dispatch).
        let json = """
        {"id":"ho-null-sid","sourceHostId":"mac-1","targetHostId":"ch_cloud","sourceSessionId":null,"harness":"claude-code","repoName":"engram","status":"claimed"}
        """
        let decoded = try JSONDecoder().decode(RemoteHandoff.self, from: Data(json.utf8))
        XCTAssertNil(decoded.sourceSessionId)
        XCTAssertTrue(decoded.isActive)
        XCTAssertTrue(decoded.isInProgress)
        XCTAssertFalse(decoded.isRunning)

        // Canonical harness mapping disables unsupported runtimes.
        XCTAssertEqual(AppModel.canonicalHandoffHarness(from: "Claude Code"), "claude-code")
        XCTAssertEqual(AppModel.canonicalHandoffHarness(from: "Gemini CLI"), "gemini-cli")
        XCTAssertEqual(AppModel.canonicalHandoffHarness(from: "Codex"), "codex")
        XCTAssertNil(AppModel.canonicalHandoffHarness(from: "Cursor"))
        XCTAssertNil(AppModel.canonicalHandoffHarness(from: "Antigravity"))

        let gateway = try await makeSignedInGateway()
        let macHost = HostBinding(
            deviceBytes: Data(repeating: 0x11, count: 16),
            hostID: "mac-studio",
            label: "Mac Studio",
            routingID: Data(repeating: 1, count: 32),
            hostEd25519: Data(repeating: 2, count: 32),
            hostX25519: Data(repeating: 3, count: 32),
            relayURL: URL(string: "wss://relay.invalid/ws"),
            lanURL: nil,
            capsMask: 31
        )
        let cloudBinding = HostBinding(
            deviceBytes: Data(repeating: 0x33, count: 16),
            hostID: "cloud-dev-1",
            label: "Cloud Dev",
            routingID: Data(repeating: 7, count: 32),
            hostEd25519: Data(repeating: 8, count: 32),
            hostX25519: Data(repeating: 9, count: 32),
            relayURL: URL(string: "wss://relay.invalid/ws"),
            lanURL: nil,
            capsMask: 31
        )
        let model = AppModel()
        model.installForTesting(
            gateway: gateway,
            hosts: [macHost, cloudBinding],
            activeHost: macHost,
            hasLoadedRequests: true,
            cloudHosts: [
                CloudHostRecord(
                    id: "ch_cloud",
                    label: "Cloud Dev",
                    provider: "cloudrun",
                    status: "running",
                    region: "us-central1",
                    hostId: "cloud-dev-1"
                )
            ],
            cloudHostsRunnerConfigured: true
        )
        let running = RemoteHandoff(
            id: "ho-run",
            sourceHostId: "mac-studio",
            targetHostId: "ch_cloud",
            sourceSessionId: nil,
            harness: "claude-code",
            repoName: "engram",
            status: "running"
        )
        XCTAssertTrue(running.isActive)
        XCTAssertFalse(running.isInProgress)
        XCTAssertTrue(running.isRunning)

        let stack = VStack(spacing: DS.s3) {
            ActiveHandoffBanner(handoff: decoded)
            ActiveHandoffBanner(handoff: running)
        }
        .padding(DS.s4)
        .background(Theme.paper)
        .environmentObject(model)
        .environmentObject(model.relay)

        try await renderPair(stack, baseName: "handoff-banners", size: CGSize(width: 393, height: 220))
    }

    func testReadOnlyContinueInteractivelyAndPrefillSnapshots() async throws {
        let catalog = HostCatalog(
            host: "Mac.lan",
            hostKind: .mac,
            caps: 31,
            features: ["spawn", "wrap"],
            maxRemoteSessions: 8,
            agents: [
                HostCatalog.Agent(id: "claude", label: "Claude Code", installed: true, wrapped: true),
                HostCatalog.Agent(id: "agy", label: "Antigravity", installed: true, wrapped: true),
                HostCatalog.Agent(id: "cursor-agent", label: "Cursor Agent", installed: true, wrapped: false),
            ],
            repos: [
                HostCatalog.Repo(id: "0123456789abcdef", name: "engram", path: "/Users/dev/repos/os/engram", lastActiveMs: 1_798_000_000_000),
                HostCatalog.Repo(id: "fedcba9876543210", name: "other", path: "/Users/dev/repos/other", lastActiveMs: 1_797_900_000_000),
            ]
        )

        // Repo prefill matching tests.
        let byName = SpawnSessionForm.matchDirectory(hint: "engram", catalog: catalog)
        XCTAssertEqual(byName?.choice, .repo("0123456789abcdef"))
        let byPath = SpawnSessionForm.matchDirectory(hint: "/Users/dev/repos/other", catalog: catalog)
        XCTAssertEqual(byPath?.choice, .repo("fedcba9876543210"))
        let byCustom = SpawnSessionForm.matchDirectory(hint: "/Users/dev/repos/new-app", catalog: catalog)
        XCTAssertEqual(byCustom?.choice, .custom)
        XCTAssertEqual(byCustom?.customPath, "/Users/dev/repos/new-app")
        XCTAssertNil(SpawnSessionForm.matchDirectory(hint: "   ", catalog: catalog))

        // Snapshot: Read-only session footer card with "Continue interactively" button.
        let footer = VStack(alignment: .leading, spacing: DS.s3) {
            HStack(alignment: .center, spacing: DS.s2) {
                StatusPill(label: "Read-only", tone: .neutral, icon: "eye", dot: false, compact: true)
                Text("Respond in the agent on your Mac.")
                    .font(Theme.secondary)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Button {} label: {
                HStack(spacing: DS.s2) {
                    Glyph("terminal", size: DS.iconSM)
                    Text("Continue interactively")
                        .lineLimit(1)
                    Spacer(minLength: DS.s2)
                    Glyph("external-link", size: DS.iconSM)
                }
                .font(Theme.rowTitle)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(SecondaryAction())
        }
        .padding(DS.s4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: DS.rCard, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: DS.rCard, style: .continuous)
                .strokeBorder(Theme.line, lineWidth: 1)
        )
        .padding(DS.s4)
        .background(Theme.paper)

        try await renderPair(footer, baseName: "readonly-continue-card", size: CGSize(width: 393, height: 150))

        // Snapshot: Pre-filled "Continue interactively" SpawnSessionForm.
        struct PrefilledFormHost: View {
            let catalog: HostCatalog
            @State var agentID: String? = "agy"
            @State var directory: SpawnDirectoryChoice? = nil
            @State var customPath = ""
            @State var prompt = "Continue the read-only Antigravity session in engram interactively."
            var body: some View {
                NavigationStack {
                    SpawnSessionForm(
                        catalog: catalog,
                        catalogTimedOut: false,
                        allowed: true,
                        canTypePrompt: true,
                        phase: .idle,
                        initialRepoHint: "engram",
                        agentID: $agentID,
                        directory: $directory,
                        customPath: $customPath,
                        prompt: $prompt
                    )
                    .navigationTitle("Continue interactively")
                    .navigationBarTitleDisplayMode(.inline)
                }
            }
        }
        try await renderPair(PrefilledFormHost(catalog: catalog), baseName: "continue-interactively-sheet", size: CGSize(width: 393, height: 852))
    }
}
