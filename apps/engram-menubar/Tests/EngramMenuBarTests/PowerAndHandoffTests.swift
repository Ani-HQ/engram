import SwiftUI
import XCTest
@testable import EngramMenuBar

private final class MockSleepAssertionDriver: SleepAssertionDriver {
    var isHeld = false
    var acquireCalls = 0
    var releaseCalls = 0
    var lastReason: String?
    var shouldFailAcquire = false

    func acquire(reason: String) -> Bool {
        acquireCalls += 1
        lastReason = reason
        if shouldFailAcquire {
            isHeld = false
            return false
        }
        isHeld = true
        return true
    }

    func release() {
        releaseCalls += 1
        isHeld = false
    }
}

final class PowerAndHandoffTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() {
        super.setUp()
        suiteName = "computer.ani.engram.tests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)!
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        defaults = nil
        suiteName = nil
        super.tearDown()
    }

    func testPowerKeepAwakeLifecycleAndPersistence() {
        let driver = MockSleepAssertionDriver()
        let manager = PowerKeepAwakeManager(driver: driver, defaults: defaults)

        XCTAssertFalse(manager.keepAwakeEnabled)
        XCTAssertEqual(manager.statusText, "Off · Mac sleeps normally")
        XCTAssertFalse(driver.isHeld)

        // Sessions arriving while disabled must not acquire an assertion.
        manager.updateActiveSessionCount(2)
        XCTAssertEqual(driver.acquireCalls, 0)
        XCTAssertEqual(manager.statusText, "Off · Mac sleeps normally")

        // Enabling while sessions are active acquires immediately and persists.
        manager.keepAwakeEnabled = true
        XCTAssertTrue(defaults.bool(forKey: PowerKeepAwakeManager.userDefaultsKey))
        XCTAssertEqual(driver.acquireCalls, 1)
        XCTAssertTrue(driver.isHeld)
        XCTAssertTrue(manager.isAssertionHeld)
        XCTAssertEqual(manager.statusText, "Awake · 2 live sessions")

        // Updating session count while already held updates text without leaking a second assertion.
        manager.updateActiveSessionCount(1)
        XCTAssertEqual(driver.acquireCalls, 1)
        XCTAssertEqual(manager.statusText, "Awake · 1 live session")

        // Dropping to zero releases the assertion and switches to standby.
        manager.updateActiveSessionCount(0)
        XCTAssertEqual(driver.releaseCalls, 1)
        XCTAssertFalse(driver.isHeld)
        XCTAssertFalse(manager.isAssertionHeld)
        XCTAssertEqual(manager.statusText, "Standby · activates on live session")

        // Live session again re-acquires.
        manager.updateActiveSessionCount(3)
        XCTAssertEqual(driver.acquireCalls, 2)
        XCTAssertTrue(driver.isHeld)
        XCTAssertEqual(manager.statusText, "Awake · 3 live sessions")

        // Toggling off releases and persists false.
        manager.keepAwakeEnabled = false
        XCTAssertFalse(defaults.bool(forKey: PowerKeepAwakeManager.userDefaultsKey))
        XCTAssertEqual(driver.releaseCalls, 2)
        XCTAssertFalse(driver.isHeld)
        XCTAssertEqual(manager.statusText, "Off · Mac sleeps normally")
    }

    func testPowerKeepAwakeReleasesOnDeinitAndHandlesAcquireFailure() {
        let driver = MockSleepAssertionDriver()
        defaults.set(true, forKey: PowerKeepAwakeManager.userDefaultsKey)

        do {
            let manager = PowerKeepAwakeManager(driver: driver, defaults: defaults)
            XCTAssertTrue(manager.keepAwakeEnabled)
            XCTAssertEqual(manager.statusText, "Standby · activates on live session")
            manager.updateActiveSessionCount(1)
            XCTAssertTrue(driver.isHeld)
        }
        // deinit must release held assertion so we never leak power assertions.
        XCTAssertFalse(driver.isHeld)
        XCTAssertGreaterThanOrEqual(driver.releaseCalls, 1)

        let failingDriver = MockSleepAssertionDriver()
        failingDriver.shouldFailAcquire = true
        let failingManager = PowerKeepAwakeManager(driver: failingDriver, defaults: defaults)
        failingManager.updateActiveSessionCount(2)
        XCTAssertFalse(failingManager.isAssertionHeld)
        XCTAssertNotNil(failingManager.lastError)
        XCTAssertEqual(failingManager.statusText, "Unavailable · Mac may sleep")
    }

    func testAppUpdateCheckerParsesSparkle2XMLAndComparesVersions() throws {
        let validSHA = String(repeating: "a1", count: 32)
        let xml = """
        <?xml version="1.0" encoding="utf-8"?>
        <rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
          <channel>
            <title>Edith Updates</title>
            <item>
              <title>Edith 1.1.0</title>
              <sparkle:version>2026122001</sparkle:version>
              <sparkle:shortVersionString>1.1.0</sparkle:shortVersionString>
              <enclosure url="https://engram.ani.computer/releases/Edith-1.1.0.dmg"
                         sparkle:sha256="\(validSHA)"
                         type="application/octet-stream" />
            </item>
            <item>
              <title>Edith 1.2.10</title>
              <sparkle:releaseNotesLink>https://engram.ani.computer/changelog/1.2.10</sparkle:releaseNotesLink>
              <enclosure url="https://engram.ani.computer/releases/Edith-1.2.10.dmg"
                         sparkle:version="2026122702"
                         sparkle:shortVersionString="1.2.10"
                         sparkle:sha256="\(validSHA)"
                         type="application/octet-stream" />
            </item>
          </channel>
        </rss>
        """
        let data = Data(xml.utf8)
        let releases = try AppUpdateChecker.parseAppcast(data: data)
        XCTAssertEqual(releases.count, 2)

        let latest = try XCTUnwrap(AppUpdateChecker.latestRelease(in: data, currentBuild: "2026122701"))
        XCTAssertEqual(latest.shortVersion, "1.2.10")
        XCTAssertEqual(latest.buildVersion, "2026122702")
        XCTAssertEqual(latest.sha256, validSHA)
        XCTAssertEqual(latest.downloadURL.absoluteString, "https://engram.ani.computer/releases/Edith-1.2.10.dmg")
        XCTAssertEqual(latest.releaseNotesURL?.absoluteString, "https://engram.ani.computer/changelog/1.2.10")

        XCTAssertNil(try AppUpdateChecker.latestRelease(in: data, currentBuild: "2026122702"))
        XCTAssertNil(try AppUpdateChecker.latestRelease(in: data, currentBuild: "2026122999"))

        XCTAssertTrue(AppUpdateChecker.isNewerBuild("1.2.10", than: "1.2.2"))
        XCTAssertTrue(AppUpdateChecker.isNewerBuild("2", than: "1.9.9"))
        XCTAssertFalse(AppUpdateChecker.isNewerBuild("1.2.2", than: "1.2.2"))
        XCTAssertFalse(AppUpdateChecker.isNewerBuild("1.2.1", than: "1.2.2"))
        XCTAssertFalse(AppUpdateChecker.isNewerBuild("1.2.beta", than: "1.2.0"))
        XCTAssertFalse(AppUpdateChecker.isNewerBuild("", than: "1"))
    }

    func testAppUpdateCheckerRejectsInsecurePrivateAndCredentialURLs() throws {
        let disallowed = [
            "http://engram.ani.computer/Edith.dmg",
            "https://user:pass@engram.ani.computer/Edith.dmg",
            "https://@engram.ani.computer/Edith.dmg",
            "https://localhost/Edith.dmg",
            "https://sub.localhost/Edith.dmg",
            "https://macbook.local/Edith.dmg",
            "https://127.0.0.1/Edith.dmg",
            "https://10.0.0.12/Edith.dmg",
            "https://172.16.0.5/Edith.dmg",
            "https://192.168.1.25/Edith.dmg",
            "https://169.254.169.254/latest/meta-data",
            "https://100.64.0.1/Edith.dmg",
            "https://0.0.0.0/Edith.dmg",
            "https://[::1]/Edith.dmg",
            "https://[fc00::1]/Edith.dmg",
            "https://[fe80::1]/Edith.dmg",
            "https://[::ffff:127.0.0.1]/Edith.dmg",
            "https://2130706433/Edith.dmg",
            "https://0177.0.0.1/Edith.dmg",
            "ftp://engram.ani.computer/Edith.dmg",
            "",
        ]
        for raw in disallowed {
            XCTAssertNil(AppUpdateChecker.validateHTTPSURL(raw), "Expected rejection for \(raw)")
        }

        XCTAssertNotNil(AppUpdateChecker.validateHTTPSURL("https://engram.ani.computer/appcast.xml"))
        XCTAssertNotNil(AppUpdateChecker.validateHTTPSURL("https://cdn.example.org/releases/edith.dmg"))

        // Appcast items with insecure URLs or malformed SHA-256 digests are skipped.
        let badXML = """
        <rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
          <channel>
            <item>
              <sparkle:version>99</sparkle:version>
              <enclosure url="http://engram.ani.computer/Edith.dmg" />
            </item>
            <item>
              <sparkle:version>100</sparkle:version>
              <enclosure url="https://127.0.0.1/Edith.dmg" />
            </item>
            <item>
              <sparkle:version>101</sparkle:version>
              <enclosure url="https://user:secret@engram.ani.computer/Edith.dmg" />
            </item>
            <item>
              <sparkle:version>102</sparkle:version>
              <enclosure url="https://engram.ani.computer/Edith.dmg" sparkle:sha256="not-hex" />
            </item>
          </channel>
        </rss>
        """
        let releases = try AppUpdateChecker.parseAppcast(data: Data(badXML.utf8))
        XCTAssertTrue(releases.isEmpty)
    }

    @MainActor
    func testAppUpdateCheckerStateTransitions() async {
        let validXML = """
        <rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
          <channel>
            <item>
              <sparkle:version>10</sparkle:version>
              <sparkle:shortVersionString>1.4.0</sparkle:shortVersionString>
              <enclosure url="https://engram.ani.computer/releases/Edith-1.4.0.dmg" />
            </item>
          </channel>
        </rss>
        """
        let checker = AppUpdateChecker(
            feedURLOverride: "https://engram.ani.computer/appcast.xml",
            currentShortVersionOverride: "1.3.0",
            currentBuildVersionOverride: "9",
            dataLoader: { _, done in done(.success(Data(validXML.utf8))) }
        )
        checker.checkForUpdates()
        try? await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(checker.availableUpdate?.shortVersion, "1.4.0")

        let insecureChecker = AppUpdateChecker(
            feedURLOverride: "http://127.0.0.1:8080/appcast.xml",
            currentShortVersionOverride: "1.3.0",
            currentBuildVersionOverride: "9",
            dataLoader: { _, done in done(.success(Data(validXML.utf8))) }
        )
        XCTAssertNil(insecureChecker.feedURL)
        insecureChecker.checkForUpdates()
        if case .failed = insecureChecker.state {
            // expected
        } else {
            XCTFail("Expected .failed state for insecure feed URL")
        }
    }

    @MainActor
    func testControllerHandlesHandoff404TargetsAndDispatch() throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send, defaults: defaults)

        // 404 from older daemon is handled honestly without error crash.
        controller.refreshHandoffTargets()
        try admin.take("GET", "/admin/handoff/targets")(404, Data("{}".utf8), nil)
        XCTAssertTrue(controller.handoffUnavailable)
        XCTAssertNil(controller.handoffError)
        XCTAssertTrue(controller.handoffHostTargets.isEmpty)

        // 200 populates targets and auto-selects the first host.
        controller.refreshHandoffTargets()
        let targetsJSON = """
        {"ok":true,"targets":[
          {"id":"host-mini","label":"Mac mini","kind":"always_on","online":true},
          {"id":"host-cloud","label":"Cloud Computer","kind":"cloud_computer","online":true}
        ]}
        """
        try admin.take("GET", "/admin/handoff/targets")(200, Data(targetsJSON.utf8), nil)
        XCTAssertFalse(controller.handoffUnavailable)
        XCTAssertEqual(controller.handoffHostTargets.count, 2)
        XCTAssertEqual(controller.selectedHandoffTargetId, "host-mini")

        controller.selectHandoffTarget("host-cloud")
        controller.dispatchActiveSessionsHandoff()
        XCTAssertTrue(controller.isDispatchingHandoff)
        let replyJSON = """
        {"ok":true,"dispatched":2,"message":"Dispatched 2 sessions to Cloud Computer."}
        """
        try admin.take("POST", "/admin/handoff/dispatch", ["targetHostId": "host-cloud"])(200, Data(replyJSON.utf8), nil)
        XCTAssertFalse(controller.isDispatchingHandoff)
        XCTAssertEqual(controller.handoffStatusMessage, "Dispatched 2 sessions to Cloud Computer.")
        XCTAssertNil(controller.handoffError)
    }

    func testHandoffHostTargetDecodesStatusAndProviderAndDefaultsOffline() throws {
        let missingOnlineJSON = """
        {"id":"host-unknown","label":"Mystery Host"}
        """
        let unknown = try JSONDecoder().decode(HandoffHostTarget.self, from: Data(missingOnlineJSON.utf8))
        XCTAssertFalse(unknown.online)
        XCTAssertNil(unknown.status)
        XCTAssertNil(unknown.provider)

        let stoppedCloudJSON = """
        {"id":"ch_123","label":"Cloud Box","provider":"cloudrun","status":"stopped"}
        """
        let stopped = try JSONDecoder().decode(HandoffHostTarget.self, from: Data(stoppedCloudJSON.utf8))
        XCTAssertFalse(stopped.online)
        XCTAssertEqual(stopped.provider, "cloudrun")
        XCTAssertEqual(stopped.status, "stopped")
        XCTAssertEqual(stopped.kindCaption, "Cloud")

        let runningCloudJSON = """
        {"id":"ch_456","label":"Active Cloud","provider":"cloudrun","status":"running"}
        """
        let running = try JSONDecoder().decode(HandoffHostTarget.self, from: Data(runningCloudJSON.utf8))
        XCTAssertTrue(running.online)
        XCTAssertEqual(running.status, "running")
        XCTAssertEqual(running.kindCaption, "Cloud")
    }

    @MainActor
    func testDisappearingTargetDisarmsSleepHandoffWithoutSilentReassign() throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send, defaults: defaults)

        controller.refreshHandoffTargets()
        let initialJSON = """
        {"ok":true,"targets":[
          {"id":"host-a","label":"Host A","provider":"mac","status":"running"},
          {"id":"host-b","label":"Host B","provider":"cloudrun","status":"running"}
        ]}
        """
        try admin.take("GET", "/admin/handoff/targets")(200, Data(initialJSON.utf8), nil)
        controller.selectHandoffTarget("host-a")
        controller.setAutoHandoffOnSleep(true)
        XCTAssertTrue(controller.autoHandoffOnSleep)

        // Refresh returns only host-b: host-a disappeared!
        controller.refreshHandoffTargets()
        let updatedJSON = """
        {"ok":true,"targets":[
          {"id":"host-b","label":"Host B","provider":"cloudrun","status":"running"}
        ]}
        """
        try admin.take("GET", "/admin/handoff/targets")(200, Data(updatedJSON.utf8), nil)
        XCTAssertFalse(controller.autoHandoffOnSleep)
        XCTAssertNil(controller.selectedHandoffTargetId)
        XCTAssertFalse(defaults.bool(forKey: DaemonController.autoHandoffKey))
        XCTAssertNil(defaults.string(forKey: DaemonController.handoffTargetKey))
    }

    @MainActor
    func testDispatchZeroCountReportsTruthfulError() throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send, defaults: defaults)

        controller.refreshHandoffTargets()
        let targetsJSON = """
        {"ok":true,"targets":[{"id":"host-b","label":"Host B","provider":"cloudrun","status":"running"}]}
        """
        try admin.take("GET", "/admin/handoff/targets")(200, Data(targetsJSON.utf8), nil)
        controller.selectHandoffTarget("host-b")

        var callbackOK: Bool?
        controller.dispatchActiveSessionsHandoff { callbackOK = $0 }
        let zeroJSON = """
        {"ok":true,"dispatchedCount":0,"errors":["No running sessions found."]}
        """
        try admin.take("POST", "/admin/handoff/dispatch", ["targetHostId": "host-b"])(200, Data(zeroJSON.utf8), nil)
        XCTAssertEqual(callbackOK, false)
        XCTAssertNil(controller.handoffStatusMessage)
        XCTAssertEqual(controller.handoffError, "No running sessions found.")
    }

    @MainActor
    func testAcceptIncomingHandoffsSettingsToggleAnd404() throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send, defaults: defaults)
        XCTAssertFalse(controller.acceptIncomingHandoffs)

        // 404 on older daemon disables cleanly without error.
        controller.refreshHandoffSettings()
        try admin.take("GET", "/admin/handoff/settings")(404, Data("{}".utf8), nil)
        XCTAssertTrue(controller.handoffSettingsUnavailable)
        XCTAssertFalse(controller.acceptIncomingHandoffs)
        XCTAssertNil(controller.handoffError)

        // 200 GET loads opt-in state.
        controller.refreshHandoffSettings()
        try admin.take("GET", "/admin/handoff/settings")(200, Data(#"{"ok":true,"acceptHandoffs":false}"#.utf8), nil)
        XCTAssertFalse(controller.handoffSettingsUnavailable)
        XCTAssertFalse(controller.acceptIncomingHandoffs)

        // POST toggles ON and persists confirmed daemon state.
        controller.setAcceptIncomingHandoffs(true)
        XCTAssertTrue(controller.isUpdatingAcceptHandoffs)
        try admin.take("POST", "/admin/handoff/settings", ["acceptHandoffs": true])(
            200,
            Data(#"{"ok":true,"acceptHandoffs":true}"#.utf8),
            nil
        )
        XCTAssertFalse(controller.isUpdatingAcceptHandoffs)
        XCTAssertTrue(controller.acceptIncomingHandoffs)
    }

    func testRemotePowerAndHandoffCardLightAndDarkSnapshots() async throws {
        try await MainActor.run {
            let targets = [
                HandoffHostTarget(id: "host-mini", label: "Mac mini", kind: "always_on", online: true),
                HandoffHostTarget(id: "host-cloud", label: "Cloud Computer", kind: "cloud_computer", online: false),
            ]

            let states: [(String, CGSize, AnyView)] = [
                (
                    "power-handoff-idle",
                    CGSize(width: 392, height: 212),
                    AnyView(
                        VStack {
                            RemotePowerAndHandoffCard(
                                keepAwakeEnabled: false,
                                keepAwakeStatusText: "Off · Mac sleeps normally",
                                keepAwakeError: nil,
                                activeSessionCount: 0,
                                autoHandoffOnSleep: false,
                                targets: [],
                                selectedTargetId: nil,
                                isLoadingTargets: false,
                                isDispatching: false,
                                handoffUnavailable: true,
                                handoffStatusMessage: nil,
                                handoffError: nil,
                                acceptIncomingHandoffs: false,
                                handoffSettingsUnavailable: false,
                                onToggleKeepAwake: { _ in },
                                onToggleAutoHandoff: { _ in },
                                onSelectTarget: { _ in },
                                onDispatchNow: {},
                                onRetryTargets: {},
                                onToggleAcceptIncomingHandoffs: { _ in }
                            )
                        }
                        .padding(16)
                    )
                ),
                (
                    "power-handoff-awake-ready",
                    CGSize(width: 392, height: 280),
                    AnyView(
                        VStack {
                            RemotePowerAndHandoffCard(
                                keepAwakeEnabled: true,
                                keepAwakeStatusText: "Awake · 2 live sessions",
                                keepAwakeError: nil,
                                activeSessionCount: 2,
                                autoHandoffOnSleep: true,
                                targets: targets,
                                selectedTargetId: "host-cloud",
                                isLoadingTargets: false,
                                isDispatching: false,
                                handoffUnavailable: false,
                                handoffStatusMessage: nil,
                                handoffError: nil,
                                acceptIncomingHandoffs: true,
                                handoffSettingsUnavailable: false,
                                onToggleKeepAwake: { _ in },
                                onToggleAutoHandoff: { _ in },
                                onSelectTarget: { _ in },
                                onDispatchNow: {},
                                onRetryTargets: {},
                                onToggleAcceptIncomingHandoffs: { _ in }
                            )
                        }
                        .padding(16)
                    )
                ),
                (
                    "power-handoff-error",
                    CGSize(width: 392, height: 356),
                    AnyView(
                        VStack {
                            RemotePowerAndHandoffCard(
                                keepAwakeEnabled: true,
                                keepAwakeStatusText: "Standby · activates on live session",
                                keepAwakeError: nil,
                                activeSessionCount: 1,
                                autoHandoffOnSleep: false,
                                targets: targets,
                                selectedTargetId: "host-mini",
                                isLoadingTargets: false,
                                isDispatching: false,
                                handoffUnavailable: false,
                                handoffStatusMessage: nil,
                                handoffError: "Gateway unreachable. Check your connection and retry.",
                                acceptIncomingHandoffs: false,
                                handoffSettingsUnavailable: true,
                                onToggleKeepAwake: { _ in },
                                onToggleAutoHandoff: { _ in },
                                onSelectTarget: { _ in },
                                onDispatchNow: {},
                                onRetryTargets: {},
                                onToggleAcceptIncomingHandoffs: { _ in }
                            )
                        }
                        .padding(16)
                    )
                ),
            ]

            for (name, size, view) in states {
                for scheme in [ColorScheme.light, .dark] {
                    let suffix = scheme == .light ? "light" : "dark"
                    let png = try EdithSnapshotRenderer.renderPNG(
                        view: view,
                        size: size,
                        colorScheme: scheme,
                        scale: 2
                    )
                    XCTAssertGreaterThan(png.count, 500, "\(name)-\(suffix)")
                    try EdithSnapshotRenderer.exportIfRequested(png, name: "\(name)-\(suffix)")
                }
            }
        }
    }
}
