import SwiftUI

struct RemoteDeviceRow: View {
    let device: PairedRemoteDevice
    @ObservedObject var store: RemoteCapsStore
    let supportsDeviceCaps: Bool
    let isRevoking: Bool
    let onUpdate: (UInt16) -> Void
    let onRevoke: () -> Void

    private var status: String {
        device.connected ? "Relay connected" : (device.hasRoute ? "Connecting" : "Paired")
    }

    private func permission(_ bit: UInt16, mask: UInt16) -> Binding<Bool> {
        Binding(
            get: { mask & bit != 0 },
            set: { enabled in onUpdate(enabled ? mask | bit : mask & ~bit) }
        )
    }

    var body: some View {
        let saving = store.isSaving(deviceId: device.id)
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                LivePulseDot(color: device.connected ? Brand.accent : Brand.muted, size: 5, active: device.connected)
                Text(device.label)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Brand.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .help(device.label)
                Spacer(minLength: 0)
                Text(status)
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(device.connected ? Brand.accent : Brand.muted)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Brand.raised, in: Capsule())
                    .fixedSize()
                Button(isRevoking ? "Revoking…" : "Revoke", action: onRevoke)
                    .buttonStyle(.plain)
                    .foregroundStyle(Brand.danger)
                    .fixedSize()
                    .disabled(saving || isRevoking)
                    .accessibilityLabel("Revoke \(device.label)")
            }
            if supportsDeviceCaps, let mask = store.effectiveMask(for: device) {
                RemotePermissionControls(
                    terminalKeyboard: permission(RemoteCapabilities.ptyWrite, mask: mask),
                    startSessions: permission(RemoteCapabilities.spawn, mask: mask),
                    baseMask: mask,
                    isDisabled: saving || isRevoking,
                    isEpaper: device.isEpaper
                )
            } else {
                Text("Update the local daemon to see and change permissions.")
                    .foregroundStyle(Brand.muted)
            }
            if saving {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text("Saving…").foregroundStyle(Brand.muted)
                }
            } else if let error = store.error(for: device.id) {
                Text(error).foregroundStyle(Brand.danger)
            }
            if store.mirrored(for: device.id) == false {
                Text("Saved on this Mac. Account sync is pending.")
                    .foregroundStyle(Brand.warning)
            }
        }
        .font(.system(size: 11))
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .contain)
    }
}
