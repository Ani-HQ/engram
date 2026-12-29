import XCTest
@testable import EngramMenuBar

final class RemoteModelsTests: XCTestCase {
    func testOptionalGrantsAreIndependentAndNeverIncludeAdmin() {
        let cases: [(Bool, Bool, UInt16)] = [
            (false, false, 7), (true, false, 15), (false, true, 23), (true, true, 31)
        ]
        for (keyboard, sessions, expected) in cases {
            XCTAssertEqual(RemoteCapabilities.mask(terminalKeyboard: keyboard, startSessions: sessions), expected)
            XCTAssertEqual(RemoteCapabilities.mask(base: .max, terminalKeyboard: keyboard, startSessions: sessions), expected)
        }
        // A view-only device must remain restricted when adding keyboard access.
        XCTAssertEqual(RemoteCapabilities.mask(base: 1, terminalKeyboard: true, startSessions: false), 9)
        XCTAssertEqual(RemoteCapabilities.mask(fromCapNames: ["VIEW", "SPAWN", "ADMIN", "OTHER"]), 17)
    }

    func testLegacyStatusDoesNotImplyAnyGrants() throws {
        let data = Data("""
        {
          "relayUrl":"wss://relay.test", "hasCredentials":true,
          "devices":[{"id":"phone","label":"Phone","connected":true,"hasRoute":true,"relayUrl":"wss://relay.test"}]
        }
        """.utf8)
        let status = try JSONDecoder().decode(RemoteStatusResponse.self, from: data)
        XCTAssertNil(status.wrap)
        XCTAssertNil(status.supportsDeviceCaps)
        XCTAssertFalse(status.canChoosePairPermissions)
        let device = try XCTUnwrap(status.devices.first)
        XCTAssertNil(device.capsMask)
        XCTAssertNil(device.resolvedCapsMask)
    }

    func testStatusDecodesExplicitMaskAndFallsBackToNames() throws {
        let data = Data("""
        {
          "relayUrl":"", "hasCredentials":true, "supportsDeviceCaps":true,
          "pendingDevice":{"id":"reader","label":"Reader","displayProfile":"Epaper296x128","capsMask":7},
          "devices":[
            {"id":"one","label":"One","connected":true,"hasRoute":true,"relayUrl":"",
             "capsMask":7,"caps":["VIEW","DECIDE","STEER"],"displayProfile":"Epaper296x128",
             "capsRevision":42,"capsSyncPending":true},
            {"id":"two","label":"Two","connected":false,"hasRoute":false,"relayUrl":"",
             "caps":["VIEW","DECIDE","STEER","PTY_WRITE","SPAWN"],"displayProfile":"RichMobile"}
          ],
          "wrap":{"dir":"~/.edith/bin","agents":[],"shellRc":false,"onPath":false}
        }
        """.utf8)
        let status = try JSONDecoder().decode(RemoteStatusResponse.self, from: data)
        XCTAssertEqual(status.supportsDeviceCaps, true)
        XCTAssertTrue(status.canChoosePairPermissions)
        XCTAssertEqual(status.wrap?.isEnabled, false)
        XCTAssertEqual(status.pendingDevice?.isEpaper, true)
        XCTAssertEqual(status.pendingDevice?.capsMask, 7)
        let first = try XCTUnwrap(status.devices.first)
        XCTAssertTrue(first.isEpaper)
        XCTAssertEqual(first.caps, ["VIEW", "DECIDE", "STEER"])
        XCTAssertEqual(first.resolvedCapsMask, 7)
        XCTAssertEqual(first.capsRevision, 42)
        XCTAssertEqual(first.capsSyncPending, true)
        let second = try XCTUnwrap(status.devices.last)
        XCTAssertFalse(second.isEpaper)
        XCTAssertNil(second.capsMask)
        XCTAssertEqual(second.resolvedCapsMask, 31)
    }

    func testConfirmWarnsAboutIncompleteAccountSyncIncludingLegacyResponses() throws {
        for json in [
            #"{"ok":true,"deviceId":"phone","label":"Phone","capsMask":7,"gatewayApproved":false,"mirrored":false}"#,
            #"{"ok":true,"gatewayApproved":false}"#
        ] {
            let response = try JSONDecoder().decode(RemoteConfirmResponse.self, from: Data(json.utf8))
            XCTAssertTrue(response.ok)
            XCTAssertEqual(response.gatewayApproved, false)
            XCTAssertEqual(response.syncNotice, "Paired on this Mac. Finishing account sync…")
        }
        let success = Data(#"{"ok":true,"gatewayApproved":true,"mirrored":true}"#.utf8)
        XCTAssertNil(try JSONDecoder().decode(RemoteConfirmResponse.self, from: success).syncNotice)
    }

    func testCapsUpdateDecodesLocalSuccessWithoutAccountMirror() throws {
        let data = Data("""
        {"ok":true,"deviceId":"phone","capsMask":31,"previousCapsMask":7,"capsRevision":4,
         "caps":["VIEW","DECIDE","STEER","PTY_WRITE","SPAWN"],"mirrored":false}
        """.utf8)
        let response = try JSONDecoder().decode(RemoteCapsUpdateResponse.self, from: data)
        XCTAssertTrue(response.ok)
        XCTAssertEqual(response.deviceId, "phone")
        XCTAssertEqual(response.capsMask, 31)
        XCTAssertEqual(response.previousCapsMask, 7)
        XCTAssertEqual(response.capsRevision, 4)
        XCTAssertEqual(response.mirrored, false)
    }

    func testPermissionErrorCodesHaveReadableMessages() {
        for code in [
            "invalid_device_id", "invalid_caps_mask", "unsupported_caps", "view_required",
            "profile_disallows_caps", "unknown_device", "trust_store_unavailable"
        ] {
            let message = RemoteCapabilities.friendlyErrorMessage(for: code)
            XCTAssertFalse(message.isEmpty)
            XCTAssertFalse(message.contains("_"), code)
        }
    }

    func testUnwrappedTerminalConfirmationHidesFakeOptionsWhileWrappedExposesInteractiveOptions() throws {
        // Defense-in-depth: even if legacy non-interactive options arrive on an unwrapped agy_cli_confirm,
        // ApprovalEntry must refuse to render fake clickable option rows.
        let unwrappedJSON = Data("""
        {
          "kind": "question",
          "id": "lqn_1",
          "title": "Antigravity wants to run a command",
          "subtitle": "Bash · cargo test",
          "harness": "antigravity",
          "agentLabel": "Antigravity",
          "tool": "agy_cli_confirm",
          "command": "cargo test",
          "options": ["Yes, run command", "No, cancel"],
          "nativeOptions": [
            { "id": "answer:0", "label": "Yes, run command", "decision": "approve", "interactive": false }
          ]
        }
        """.utf8)
        let unwrapped = try JSONDecoder().decode(ApprovalEntry.self, from: unwrappedJSON)
        XCTAssertTrue(unwrapped.isTerminalConfirmation)
        XCTAssertTrue(unwrapped.isReadOnlyTerminalConfirmation)
        XCTAssertTrue(unwrapped.displayNativeOptions.isEmpty)
        XCTAssertEqual(unwrapped.cleanCommandText, "cargo test")

        let wrappedJSON = Data("""
        {
          "kind": "question",
          "id": "lqn_2",
          "title": "Antigravity wants to run a command",
          "subtitle": "Bash · cargo test",
          "harness": "antigravity",
          "agentLabel": "Antigravity",
          "tool": "agy_cli_confirm",
          "command": "cargo test",
          "nativeOptions": [
            { "id": "pty:approve", "label": "Yes, run command", "description": "Runs in terminal", "decision": "approve", "tone": "primary", "interactive": true },
            { "id": "pty:deny", "label": "No, cancel", "description": "Presses Esc", "decision": "deny", "tone": "danger", "interactive": true }
          ]
        }
        """.utf8)
        let wrapped = try JSONDecoder().decode(ApprovalEntry.self, from: wrappedJSON)
        XCTAssertTrue(wrapped.isTerminalConfirmation)
        XCTAssertFalse(wrapped.isReadOnlyTerminalConfirmation)
        XCTAssertTrue(wrapped.hasInteractiveQuestionOptions)
        XCTAssertEqual(wrapped.displayNativeOptions.map(\.id), ["pty:approve", "pty:deny"])
    }
}
