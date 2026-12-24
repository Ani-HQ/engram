import XCTest
@testable import EngramMenuBar

@MainActor
final class RemoteAdminStub {
    private var pending: [(String, String, [String: Any]?, DaemonController.RemoteReply)] = []
    var isEmpty: Bool { pending.isEmpty }

    func send(_ method: String, _ path: String, _ body: [String: Any]?, _ reply: @escaping DaemonController.RemoteReply) {
        pending.append((method, path, body, reply))
    }

    func take(_ method: String, _ path: String, _ body: [String: Any]? = nil) throws -> DaemonController.RemoteReply {
        let request = try XCTUnwrap(pending.first)
        pending.removeFirst()
        XCTAssertEqual(request.0, method)
        XCTAssertEqual(request.1, path)
        XCTAssertEqual(request.2 as NSDictionary?, body as NSDictionary?)
        return request.3
    }
}

final class RemotePermissionStateTests: XCTestCase {
    private let phone = PendingRemoteDevice(id: "a", label: "Phone")
    private let tablet = PendingRemoteDevice(id: "b", label: "Tablet")

    @MainActor
    func testControllerConfirmsOnceAndReportsPartialSuccessAcrossRefresh() async throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)
        let pending = Data("""
        {"relayUrl":"","hasCredentials":true,"devices":[],"pendingDevice":{"id":"a","label":"Phone"},
         "activeOffer":{"offerId":"offer","pairingCode":"code","hostId":"mac","relayUrl":"","expiresAt":"later"}}
        """.utf8)
        controller.refreshRemoteStatus()
        try admin.take("GET", "/admin/remote/status")(200, pending, nil)
        let draft = controller.pendingPairPermissions
        draft.terminalKeyboard = true
        controller.confirmRemotePairing(capsMask: draft.selectedCapsMask)
        let reply = try admin.take("POST", "/admin/remote/confirm", ["capsMask": 15])
        controller.refreshRemoteStatus()
        try admin.take("GET", "/admin/remote/status")(200, pending, nil)
        XCTAssertTrue(draft.submitting)
        controller.confirmRemotePairing()
        XCTAssertTrue(admin.isEmpty)

        reply(200, Data(#"{"ok":true,"deviceId":"a","capsMask":15,"gatewayApproved":false}"#.utf8), nil)
        XCTAssertNil(draft.deviceID)
        XCTAssertFalse(draft.submitting)
        XCTAssertNil(controller.remoteStatus?.pendingDevice)
        try admin.take("GET", "/admin/remote/status")(200, Data(#"{"relayUrl":"","hasCredentials":true,"devices":[]}"#.utf8), nil)
        XCTAssertEqual(controller.remoteSyncNotice, "Paired on this Mac. Finishing account sync…")
        XCTAssertEqual(controller.lastMessage, controller.remoteSyncNotice)
    }

    @MainActor
    func testControllerPreservesDraftOnRejectionAndClearsItOnCancel() async throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)
        controller.refreshRemoteStatus()
        let pending = Data(#"{"relayUrl":"","hasCredentials":true,"devices":[],"pendingDevice":{"id":"a","label":"Phone"}}"#.utf8)
        try admin.take("GET", "/admin/remote/status")(200, pending, nil)
        controller.confirmRemotePairing()
        try admin.take("POST", "/admin/remote/confirm", ["capsMask": 7])(400, Data(#"{"error":"unsupported_caps"}"#.utf8), nil)
        let draft = controller.pendingPairPermissions
        XCTAssertEqual(draft.deviceID, phone.id)
        XCTAssertEqual(draft.error, RemoteCapabilities.friendlyErrorMessage(for: "unsupported_caps"))
        XCTAssertFalse(draft.submitting)
        draft.startSessions = true
        controller.cancelRemotePairing()
        try admin.take("POST", "/admin/remote/cancel", [:])(200, Data(#"{"ok":true}"#.utf8), nil)
        XCTAssertNil(draft.deviceID)
        XCTAssertFalse(draft.startSessions)
        XCTAssertNil(draft.error)
    }

    @MainActor
    func testControllerSerializesRevokeAndSavePerDevice() async throws {
        let admin = RemoteAdminStub()
        let controller = DaemonController(remoteAdmin: admin.send)
        controller.refreshRemoteStatus()
        try admin.take("GET", "/admin/remote/status")(200, Data("""
        {"relayUrl":"","hasCredentials":true,"devices":[
          {"id":"a","label":"Phone","connected":true,"hasRoute":true,"relayUrl":"","capsMask":7},
          {"id":"b","label":"Tablet","connected":false,"hasRoute":true,"relayUrl":"","capsMask":7}
        ]}
        """.utf8), nil)
        controller.updateRemoteDeviceCaps(deviceId: "a", capsMask: 39)
        XCTAssertTrue(admin.isEmpty)
        controller.updateRemoteDeviceCaps(deviceId: "a", capsMask: 23)
        let save = try admin.take("POST", "/admin/remote/caps", ["deviceId": "a", "capsMask": 23])
        controller.revokeRemoteDevice("a")
        controller.revokeRemoteDevice("b")
        let revoke = try admin.take("POST", "/admin/remote/revoke", ["deviceId": "b"])
        controller.revokeRemoteDevice("b")
        controller.updateRemoteDeviceCaps(deviceId: "b", capsMask: 31)
        XCTAssertTrue(admin.isEmpty)
        XCTAssertEqual(controller.revokingDeviceIds, ["b"])
        save(200, Data(#"{"ok":true,"deviceId":"a","capsMask":23,"previousCapsMask":7,"caps":["VIEW","DECIDE","STEER","SPAWN"],"mirrored":false}"#.utf8), nil)
        revoke(200, Data(#"{"ok":true}"#.utf8), nil)
        XCTAssertTrue(controller.revokingDeviceIds.isEmpty)
        XCTAssertEqual(controller.remoteStatus?.devices.map(\.id), ["a"])
        XCTAssertEqual(controller.remoteCapsStore.deviceSaves["a"]?.confirmedMask, 23)
        XCTAssertEqual(controller.remoteCapsStore.mirrored(for: "a"), false)
    }

    @MainActor
    func testDraftBelongsToOneOfferAndDevice() async {
        let draft = PendingPairPermissions()
        draft.syncPending(offerID: "first", device: phone)
        XCTAssertFalse(draft.terminalKeyboard)
        XCTAssertFalse(draft.startSessions)
        XCTAssertEqual(draft.selectedCapsMask, 7)
        draft.terminalKeyboard = true
        draft.startSessions = true
        draft.submitting = true
        draft.error = "Retry"

        draft.syncPending(offerID: "first", device: phone)
        XCTAssertEqual(draft.selectedCapsMask, 31)
        XCTAssertTrue(draft.submitting)
        XCTAssertEqual(draft.error, "Retry")

        draft.syncPending(offerID: "first", device: tablet)
        XCTAssertEqual(draft.deviceID, tablet.id)
        XCTAssertFalse(draft.terminalKeyboard)
        XCTAssertFalse(draft.startSessions)
        XCTAssertFalse(draft.submitting)
        XCTAssertNil(draft.error)
        draft.startSessions = true
        draft.syncPending(offerID: "second", device: tablet)
        XCTAssertEqual(draft.selectedCapsMask, 7)
        draft.terminalKeyboard = true
        draft.syncPending(offerID: "second", device: nil)
        XCTAssertNil(draft.deviceID)
        XCTAssertNil(draft.offerID)
        XCTAssertEqual(draft.selectedCapsMask, 7)
    }

    @MainActor
    func testEpaperAndUnsupportedDaemonKeepBaseline() async {
        let draft = PendingPairPermissions()
        let display = PendingRemoteDevice(id: "e", label: "Display", displayProfile: "Epaper296x128")
        draft.syncPending(offerID: "first", device: display)
        draft.terminalKeyboard = true
        draft.startSessions = true
        XCTAssertEqual(draft.selectedCapsMask, 7)

        draft.syncPending(offerID: "second", device: phone)
        draft.supportsDeviceCaps = false
        draft.terminalKeyboard = true
        draft.startSessions = true
        XCTAssertEqual(draft.selectedCapsMask, 7)
    }

    @MainActor
    func testHUDSharesPopoverDraftAndRemainsBusyAcrossRepeatedPolls() async {
        let draft = PendingPairPermissions()
        let hud = AlertHUDController(
            pendingPairPermissions: draft,
            onApprove: { _, _ in }, onDeny: { _, _ in }, onSelectOption: { _, _ in },
            onReply: { _, _ in }, onJump: { _ in }, onDismiss: { _ in }
        )
        draft.syncPending(offerID: "first", device: phone)
        hud.updatePendingPair(phone)
        draft.terminalKeyboard = true
        XCTAssertEqual(hud.pendingPairPermissions.selectedCapsMask, 15)
        hud.pendingPairPermissions.startSessions = true
        XCTAssertEqual(draft.selectedCapsMask, 31)
        hud.setPendingPairBusy(true)
        draft.submitting = true

        let renamed = PendingRemoteDevice(id: phone.id, label: "Renamed")
        draft.syncPending(offerID: "first", device: renamed)
        hud.updatePendingPair(renamed)
        XCTAssertEqual(hud.pendingPair, renamed)
        XCTAssertTrue(hud.pendingPairBusy)
        XCTAssertTrue(hud.pendingPairPermissions.submitting)
        XCTAssertEqual(draft.selectedCapsMask, 31)
        hud.updatePendingPair(tablet)
        XCTAssertFalse(hud.pendingPairBusy)
    }

    @MainActor
    func testFailureRollsBackOnlyOneDeviceAndIgnoresLateCallbacks() async {
        let store = RemoteCapsStore()
        let a = PairedRemoteDevice(id: "a", label: "Phone", capsMask: 7)
        let b = PairedRemoteDevice(id: "b", label: "Tablet", capsMask: 15)
        let first = store.beginSave(deviceId: a.id, currentMask: 7, targetMask: 23)
        let second = store.beginSave(deviceId: b.id, currentMask: 15, targetMask: 31)
        XCTAssertEqual(store.effectiveMask(for: a), 23)
        XCTAssertEqual(store.effectiveMask(for: b), 31)
        store.failSave(deviceId: a.id, requestID: first, error: "Rejected")
        store.reconcilePolledDevices([a, b], pollStartedGeneration: store.mutationGeneration)
        XCTAssertEqual(store.effectiveMask(for: a), 7)
        XCTAssertEqual(store.error(for: a.id), "Rejected")
        XCTAssertFalse(store.isSaving(deviceId: a.id))
        XCTAssertTrue(store.isSaving(deviceId: b.id))
        XCTAssertEqual(store.effectiveMask(for: b), 31)
        XCTAssertNil(store.error(for: b.id))

        let retry = store.beginSave(deviceId: a.id, currentMask: 7, targetMask: 15)
        store.completeSave(deviceId: a.id, requestID: first, confirmedMask: 23)
        store.failSave(deviceId: a.id, requestID: first, error: "Late")
        XCTAssertNil(store.error(for: a.id))
        XCTAssertEqual(store.deviceSaves[a.id]?.requestID, retry)
        store.completeSave(deviceId: b.id, requestID: second, confirmedMask: 31)
        XCTAssertEqual(store.effectiveMask(for: b), 31)
    }

    @MainActor
    func testGenerationProtectsInFlightAndConfirmedMasksWithoutRevisions() async {
        let store = RemoteCapsStore()
        var phone = PairedRemoteDevice(id: "a", label: "Phone", capsMask: 7)
        let before = store.mutationGeneration
        let request = store.beginSave(deviceId: phone.id, currentMask: 7, targetMask: 15)
        let during = store.mutationGeneration
        store.reconcilePolledDevices([phone], pollStartedGeneration: during)
        XCTAssertEqual(store.effectiveMask(for: phone), 15)
        store.reconcilePolledDevices([], pollStartedGeneration: during)
        XCTAssertTrue(store.isSaving(deviceId: phone.id))

        store.completeSave(deviceId: phone.id, requestID: request, confirmedMask: 15, mirrored: false)
        for generation in [before, during] {
            store.reconcilePolledDevices([phone], pollStartedGeneration: generation)
            store.reconcilePolledDevices([], pollStartedGeneration: generation)
            XCTAssertEqual(store.effectiveMask(for: phone), 15)
            XCTAssertEqual(store.mirrored(for: phone.id), false)
        }
        phone.capsMask = 15
        store.reconcilePolledDevices([phone], pollStartedGeneration: store.mutationGeneration)
        XCTAssertEqual(store.mirrored(for: phone.id), false)
        phone.capsSyncPending = false
        store.reconcilePolledDevices([phone], pollStartedGeneration: store.mutationGeneration)
        XCTAssertEqual(store.mirrored(for: phone.id), true)
        store.reconcilePolledDevices([], pollStartedGeneration: store.mutationGeneration)
        XCTAssertTrue(store.deviceSaves.isEmpty)
    }

    @MainActor
    func testRevisionOrderingIndependentOfMutationsOnOtherDevices() async {
        let store = RemoteCapsStore()
        var phone = PairedRemoteDevice(id: "a", label: "Phone", capsMask: 7, capsRevision: 4)
        let request = store.beginSave(deviceId: phone.id, currentMask: 7, targetMask: 31, currentRevision: 4)
        store.completeSave(deviceId: phone.id, requestID: request, confirmedMask: 31, revision: 5)
        let poll = store.mutationGeneration
        store.reconcilePolledDevices([phone], pollStartedGeneration: poll)
        XCTAssertEqual(store.effectiveMask(for: phone), 31)

        _ = store.beginSave(deviceId: "b", currentMask: 7, targetMask: 15)
        phone.capsMask = 23
        phone.capsRevision = 6
        phone.capsSyncPending = true
        store.reconcilePolledDevices([phone], pollStartedGeneration: poll)
        XCTAssertEqual(store.effectiveMask(for: phone), 23)
        XCTAssertEqual(store.deviceSaves[phone.id]?.confirmedRevision, 6)
        XCTAssertEqual(store.mirrored(for: phone.id), false)
        XCTAssertTrue(store.isSaving(deviceId: "b"))

        let legacy = PairedRemoteDevice(id: phone.id, label: phone.label)
        store.reconcilePolledDevices([legacy], pollStartedGeneration: store.mutationGeneration)
        XCTAssertNil(store.effectiveMask(for: legacy))
    }
}
