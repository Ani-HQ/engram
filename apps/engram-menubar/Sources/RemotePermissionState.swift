import Combine
import Foundation

/// One draft shared by the popover and the pairing HUD for the current invitation.
@MainActor
final class PendingPairPermissions: ObservableObject {
    @Published var terminalKeyboard = false
    @Published var startSessions = false
    @Published var submitting = false
    @Published var error: String?
    @Published var supportsDeviceCaps = true
    private(set) var offerID: String?
    private(set) var deviceID: String?
    @Published private(set) var isEpaper = false

    var selectedCapsMask: UInt16 {
        guard supportsDeviceCaps, !isEpaper else { return RemoteCapabilities.baseline }
        return RemoteCapabilities.mask(
            base: RemoteCapabilities.baseline,
            terminalKeyboard: terminalKeyboard,
            startSessions: startSessions
        )
    }

    func syncPending(offerID: String?, device: PendingRemoteDevice?) {
        guard let device else {
            reset()
            return
        }
        if self.offerID != offerID || deviceID != device.id {
            reset()
            self.offerID = offerID
            deviceID = device.id
        }
        if isEpaper != device.isEpaper { isEpaper = device.isEpaper }
    }

    func reset() {
        offerID = nil
        deviceID = nil
        if isEpaper { isEpaper = false }
        if terminalKeyboard { terminalKeyboard = false }
        if startSessions { startSessions = false }
        if submitting { submitting = false }
        if error != nil { error = nil }
    }
}

struct DeviceCapSaveState: Equatable {
    var confirmedMask: UInt16
    var confirmedRevision: UInt64
    var optimisticMask: UInt16?
    var requestID: UUID?
    var isSaving: Bool { requestID != nil }
    var error: String?
    var mirrored: Bool?
}

@MainActor
final class RemoteCapsStore: ObservableObject {
    @Published private(set) var deviceSaves: [String: DeviceCapSaveState] = [:]
    private(set) var mutationGeneration: UInt64 = 0
    private var deviceMutationGeneration: [String: UInt64] = [:]

    // Record both edges of each request. A poll begun during the save can
    // still return the old mask after the daemon has acknowledged the change.
    private func recordMutation(_ state: DeviceCapSaveState, for deviceId: String) {
        mutationGeneration += 1
        deviceMutationGeneration[deviceId] = mutationGeneration
        deviceSaves[deviceId] = state
    }

    func beginSave(
        deviceId: String, currentMask: UInt16, targetMask: UInt16, currentRevision: UInt64 = 0
    ) -> UUID {
        let requestID = UUID()
        var state: DeviceCapSaveState
        if let previous = deviceSaves[deviceId], previous.confirmedRevision >= currentRevision {
            state = previous
        } else {
            state = DeviceCapSaveState(confirmedMask: currentMask, confirmedRevision: currentRevision)
        }
        state.requestID = requestID
        state.optimisticMask = targetMask
        state.error = nil
        recordMutation(state, for: deviceId)
        return requestID
    }

    func completeSave(
        deviceId: String, requestID: UUID, confirmedMask: UInt16,
        revision: UInt64? = nil, mirrored: Bool? = nil
    ) {
        guard var state = deviceSaves[deviceId], state.requestID == requestID else { return }
        state.confirmedMask = confirmedMask
        state.confirmedRevision = revision ?? state.confirmedRevision
        state.mirrored = mirrored
        state.optimisticMask = nil
        state.requestID = nil
        recordMutation(state, for: deviceId)
    }

    func failSave(deviceId: String, requestID: UUID, error: String) {
        guard var state = deviceSaves[deviceId], state.requestID == requestID else { return }
        state.optimisticMask = nil
        state.requestID = nil
        state.error = error
        recordMutation(state, for: deviceId)
    }

    func reconcilePolledDevices(_ devices: [PairedRemoteDevice], pollStartedGeneration: UInt64) {
        func canReconcile(_ id: String) -> Bool {
            !isSaving(deviceId: id) && pollStartedGeneration >= (deviceMutationGeneration[id] ?? 0)
        }

        let ids = Set(devices.map(\.id))
        var next = deviceSaves
        for id in deviceSaves.keys where !ids.contains(id) && canReconcile(id) {
            next.removeValue(forKey: id)
            deviceMutationGeneration.removeValue(forKey: id)
        }
        for device in devices where canReconcile(device.id) {
            let previous = deviceSaves[device.id]
            if let revision = device.capsRevision, revision < (previous?.confirmedRevision ?? 0) {
                continue
            }
            guard let mask = device.resolvedCapsMask else {
                // A legacy daemon cannot confirm any grants.
                next.removeValue(forKey: device.id)
                deviceMutationGeneration.removeValue(forKey: device.id)
                continue
            }

            let unchanged = previous?.confirmedMask == mask
            next[device.id] = DeviceCapSaveState(
                confirmedMask: mask,
                confirmedRevision: device.capsRevision ?? previous?.confirmedRevision ?? 0,
                error: unchanged ? previous?.error : nil,
                mirrored: device.capsSyncPending.map { !$0 } ?? (unchanged ? previous?.mirrored : nil)
            )
        }
        if next != deviceSaves { deviceSaves = next }
    }

    func effectiveMask(for device: PairedRemoteDevice) -> UInt16? {
        let state = deviceSaves[device.id]
        return state?.optimisticMask ?? state?.confirmedMask ?? device.resolvedCapsMask
    }

    func isSaving(deviceId: String) -> Bool { deviceSaves[deviceId]?.isSaving == true }
    func error(for deviceId: String) -> String? { deviceSaves[deviceId]?.error }
    func mirrored(for deviceId: String) -> Bool? { deviceSaves[deviceId]?.mirrored }
}
