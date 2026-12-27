import SwiftUI
import XCTest
@testable import EngramMenuBar

final class RemoteIdeBridgeSnapshotTests: XCTestCase {
    func testIdeBridgeStatusDecodesArrayAndKeyedShapes() throws {
        let arrayJSON = """
        {
          "ok": true,
          "extensionDirName": "ani-hq.edith-ide-bridge-0.1.0",
          "ides": [
            { "ide": "cursor", "label": "Cursor", "installed": true, "connected": true, "detected": true, "version": "0.1.0" },
            { "ide": "antigravity", "label": "Antigravity", "installed": false, "connected": false, "detected": true },
            { "ide": "vscode", "label": "VS Code", "installed": true, "connected": false, "detected": true, "version": "0.1.0" }
          ]
        }
        """
        let fromArray = try JSONDecoder().decode(IdeBridgeStatus.self, from: Data(arrayJSON.utf8))
        XCTAssertEqual(fromArray.entries.count, 3)
        XCTAssertEqual(fromArray.installedCount, 2)
        XCTAssertTrue(fromArray.hasAnyInstalled)
        XCTAssertTrue(fromArray.entries[0].connected)
        XCTAssertFalse(fromArray.entries[2].connected)

        let keyedJSON = """
        {
          "ok": true,
          "cursor": { "id": "cursor", "installed": true, "detected": true },
          "antigravity": { "id": "antigravity", "installed": false, "detected": false },
          "vscode": { "id": "vscode", "installed": false, "detected": true }
        }
        """
        let fromKeyed = try JSONDecoder().decode(IdeBridgeStatus.self, from: Data(keyedJSON.utf8))
        XCTAssertEqual(fromKeyed.entries.count, 3)
        XCTAssertEqual(fromKeyed.installedCount, 1)
        XCTAssertEqual(fromKeyed.entries.map(\.label), ["Cursor", "Antigravity", "VS Code"])
    }

    @MainActor
    func testControllerHandles404AndInstallOverAdminSocket() throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)

        controller.refreshIdeBridgeStatus()
        try admin.take("GET", "/admin/ide-bridge/status")(404, Data("{}".utf8), nil)
        XCTAssertTrue(controller.ideBridgeUnavailable)
        XCTAssertNil(controller.ideBridgeError)

        controller.refreshIdeBridgeStatus()
        let notInstalled = """
        {"ok":true,"ides":[
          {"id":"cursor","installed":false,"detected":true},
          {"id":"antigravity","installed":false,"detected":true},
          {"id":"vscode","installed":false,"detected":false}
        ]}
        """
        try admin.take("GET", "/admin/ide-bridge/status")(200, Data(notInstalled.utf8), nil)
        XCTAssertFalse(controller.ideBridgeUnavailable)
        XCTAssertEqual(controller.ideBridgeStatus?.installedCount, 0)

        controller.installIdeBridge()
        XCTAssertTrue(controller.isIdeBridgeBusy)
        let installed = """
        {"ok":true,"ides":[
          {"id":"cursor","installed":true,"detected":true,"version":"0.4.0"},
          {"id":"antigravity","installed":true,"detected":true,"version":"0.4.0"},
          {"id":"vscode","installed":false,"detected":false}
        ]}
        """
        try admin.take("POST", "/admin/ide-bridge/install", [:])(200, Data(installed.utf8), nil)
        XCTAssertFalse(controller.isIdeBridgeBusy)
        XCTAssertEqual(controller.ideBridgeStatus?.installedCount, 2)
        XCTAssertNil(controller.ideBridgeError)
    }

    func testIdeBridgeCardLightAndDarkSnapshots() async throws {
        try await MainActor.run {
            let populated = IdeBridgeStatus(ides: [
                IdeBridgeEntry(id: "cursor", installed: true, detected: true, version: "0.4.0"),
                IdeBridgeEntry(id: "antigravity", installed: false, detected: true),
                IdeBridgeEntry(id: "vscode", installed: true, detected: true, version: "0.4.0"),
            ])
            let empty = IdeBridgeStatus(ides: [
                IdeBridgeEntry(id: "cursor", installed: false, detected: true),
                IdeBridgeEntry(id: "antigravity", installed: false, detected: true),
                IdeBridgeEntry(id: "vscode", installed: false, detected: false),
            ])

            let states: [(String, CGSize, AnyView)] = [
                (
                    "ide-bridge-populated",
                    CGSize(width: 392, height: 220),
                    AnyView(
                        VStack {
                            RemoteIdeBridgeCard(
                                status: populated,
                                isBusy: false,
                                unavailable: false,
                                error: nil,
                                onInstall: {},
                                onRetry: {}
                            )
                        }
                        .padding(16)
                    )
                ),
                (
                    "ide-bridge-empty",
                    CGSize(width: 392, height: 220),
                    AnyView(
                        VStack {
                            RemoteIdeBridgeCard(
                                status: empty,
                                isBusy: false,
                                unavailable: false,
                                error: nil,
                                onInstall: {},
                                onRetry: {}
                            )
                        }
                        .padding(16)
                    )
                ),
                (
                    "ide-bridge-unavailable",
                    CGSize(width: 392, height: 112),
                    AnyView(
                        VStack {
                            RemoteIdeBridgeCard(
                                status: nil,
                                isBusy: false,
                                unavailable: true,
                                error: nil,
                                onInstall: {},
                                onRetry: {}
                            )
                        }
                        .padding(16)
                    )
                ),
                (
                    "ide-bridge-error",
                    CGSize(width: 392, height: 196),
                    AnyView(
                        VStack {
                            RemoteIdeBridgeCard(
                                status: nil,
                                isBusy: false,
                                unavailable: false,
                                error: "Daemon offline. Start Edith and retry.",
                                onInstall: {},
                                onRetry: {}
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
