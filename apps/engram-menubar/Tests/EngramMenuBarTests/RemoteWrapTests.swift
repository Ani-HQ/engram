import XCTest
@testable import EngramMenuBar

final class RemoteWrapTests: XCTestCase {
    @MainActor
    func testControllerUsesWrapActionsAndIgnoresStalePollAcrossRetry() async throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)
        controller.toggleRemotePairingCard()
        let off = #"{"dir":"~/.edith/bin","agents":[{"id":"claude","installed":false,"modified":false,"realBinary":true}],"shellRc":false,"onPath":false}"#
        try admin.take("GET", "/admin/remote/wrap")(200, Data(off.utf8), nil)
        let poll = try admin.take("GET", "/admin/remote/status")
        try admin.take("GET", "/admin/ide-bridge/status")(404, Data("{}".utf8), nil)
        let install: [String: Any] = ["action": "install", "shellRc": true]
        controller.toggleAutoWrap(enabled: true)
        XCTAssertTrue(controller.isWrapBusy)
        try admin.take("POST", "/admin/remote/wrap", install)(409, Data(#"{"error":"unsafe_directory"}"#.utf8), nil)
        XCTAssertEqual(controller.wrapError, RemoteCapabilities.friendlyErrorMessage(for: "unsafe_directory"))
        XCTAssertEqual(controller.remoteWrapStatus?.isEnabled, false)
        controller.retryWrap()
        try admin.take("POST", "/admin/remote/wrap", install)(200, Data("""
        {"ok":true,"dir":"~/.edith/bin","agents":[{"id":"claude","installed":true,"modified":false,"realBinary":true}],
         "shellRc":true,"onPath":false}
        """.utf8), nil)
        poll(200, Data(#"{"relayUrl":"","hasCredentials":true,"devices":[],"wrap":\#(off)}"#.utf8), nil)
        XCTAssertEqual(controller.remoteWrapStatus?.isEnabled, true)
        XCTAssertFalse(controller.isWrapBusy)
        XCTAssertNil(controller.wrapError)
        controller.toggleAutoWrap(enabled: false)
        try admin.take("POST", "/admin/remote/wrap", ["action": "uninstall", "shellRc": true])(200, Data(off.utf8), nil)
        XCTAssertEqual(controller.remoteWrapStatus?.isEnabled, false)
        controller.toggleRemotePairingCard()
    }

    private func status(_ json: String) throws -> RemoteWrapStatus {
        try JSONDecoder().decode(RemoteWrapStatus.self, from: Data(json.utf8))
    }

    func testGetStatusReportsInstalledShimsIndependentlyOfPath() throws {
        let wrap = try status("""
        {"dir":"~/.edith/bin","agents":[
            {"id":"claude","installed":true,"modified":false,"realBinary":true},
            {"id":"codex","installed":false,"modified":false,"realBinary":true}
        ],"shellRc":false,"onPath":true}
        """)
        XCTAssertNil(wrap.ok)
        XCTAssertTrue(wrap.isEnabled)
        XCTAssertTrue(wrap.hasAvailableAgents)
        XCTAssertEqual(wrap.displayAgents, ["Claude Code"])
        XCTAssertEqual(wrap.shimDirectoryDisplay, "~/.edith/bin")
        XCTAssertFalse(wrap.shellRcConfigured)
        XCTAssertEqual(wrap.pathActiveInCurrentEnv, true)
        XCTAssertTrue(wrap.isPartiallyConfigured)
    }

    func testPostInstallCanHaveConfiguredShellWithStaleDaemonPath() throws {
        let wrap = try status("""
        {"ok":true,"dir":"/example/.edith/bin","agents":[
            {"id":"codex","installed":true,"modified":false,"realBinary":true},
            {"id":"gemini","installed":true,"modified":false,"realBinary":true}
        ],"shellRc":true,"onPath":false}
        """)
        XCTAssertEqual(wrap.ok, true)
        XCTAssertTrue(wrap.isEnabled)
        XCTAssertEqual(wrap.shimDirectoryDisplay, "/example/.edith/bin")
        XCTAssertEqual(wrap.displayAgents, ["Codex", "Gemini CLI"])
        XCTAssertTrue(wrap.shellRcConfigured)
        XCTAssertEqual(wrap.pathActiveInCurrentEnv, false)
        XCTAssertFalse(wrap.isPartiallyConfigured)
    }

    func testUninstallLeavesRealBinaryAvailableAndDetectsModifiedShim() throws {
        let wrap = try status("""
        {"ok":true,"dir":"~/.edith/bin","agents":[
            {"id":"codex","installed":false,"modified":true,"realBinary":true}
        ],"shellRc":false,"onPath":true}
        """)
        XCTAssertFalse(wrap.isEnabled)
        XCTAssertTrue(wrap.hasAvailableAgents)
        XCTAssertTrue(wrap.displayAgents.isEmpty)
        XCTAssertTrue(wrap.isPartiallyConfigured)
        XCTAssertEqual(wrap.modifiedAgentIds, ["codex"])
    }

    func testAbsentAgentsAndMissingRealBinary() throws {
        let empty = try status(#"{"dir":"~/.edith/bin","agents":[],"shellRc":false,"onPath":false}"#)
        XCTAssertFalse(empty.isEnabled)
        XCTAssertFalse(empty.hasAvailableAgents)
        XCTAssertFalse(empty.isPartiallyConfigured)
        let orphan = try status("""
        {"dir":"~/.edith/bin","agents":[
            {"id":"claude","installed":true,"modified":false,"realBinary":false}
        ],"shellRc":true,"onPath":true}
        """)
        XCTAssertTrue(orphan.isEnabled)
        XCTAssertFalse(orphan.hasAvailableAgents)
        XCTAssertTrue(orphan.isPartiallyConfigured)
    }

    func testAvailableAgentWithoutShimIsReportedAlongsideInstalledAgents() throws {
        let wrap = try status("""
        {"dir":"~/.edith/bin","agents":[
            {"id":"claude","installed":true,"modified":false,"realBinary":true},
            {"id":"codex","installed":false,"modified":false,"realBinary":true}
        ],"shellRc":true,"onPath":true}
        """)
        XCTAssertTrue(wrap.isPartiallyConfigured)
        XCTAssertEqual(wrap.displayAgents, ["Claude Code"])
    }

    func testAggregateFallbackStatusPreservesShellPathWithoutInventingActivePath() throws {
        let wrap = try status("""
        {"enabled":true,"shimDirectory":"~/tools","shimDirectoryReady":true,
         "wrappedAgents":["claude","codex","gemini"],"shellRCPath":"~/.zshrc",
         "pathConfigured":true,"error":null}
        """)
        XCTAssertTrue(wrap.isEnabled)
        XCTAssertTrue(wrap.hasAvailableAgents)
        XCTAssertEqual(wrap.displayAgents, ["Claude Code", "Codex", "Gemini CLI"])
        XCTAssertEqual(wrap.shimDirectoryDisplay, "~/tools")
        XCTAssertEqual(wrap.shellRCPath, "~/.zshrc")
        XCTAssertTrue(wrap.shellRcConfigured)
        XCTAssertNil(wrap.pathActiveInCurrentEnv)
        XCTAssertFalse(wrap.isPartiallyConfigured)
    }

    func testAggregateDirectoryFailureAndDaemonError() throws {
        let partial = try status("""
        {"enabled":true,"shimDirectory":"~/tools","shimDirectoryReady":false,
         "wrappedAgents":["aider"],"pathConfigured":true}
        """)
        XCTAssertTrue(partial.isPartiallyConfigured)
        let failure = try status(#"{"error":"unsafe_directory"}"#)
        XCTAssertEqual(failure.error, "unsafe_directory")
        XCTAssertFalse(failure.isEnabled)
    }
}
