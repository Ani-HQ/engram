import SwiftUI

struct RemoteDeviceRow: View {
    let device: PairedRemoteDevice
    @ObservedObject var store: RemoteCapsStore
    let supportsDeviceCaps: Bool
    let isRevoking: Bool
    let onUpdate: (UInt16) -> Void
    let onRevoke: () -> Void

    private var iconName: String {
        if device.isEpaper { return "display" }
        let lower = device.label.lowercased()
        if lower.contains("ipad") { return "ipad" }
        if lower.contains("browser") || lower.contains("web") || lower.contains("chrome") || lower.contains("safari") {
            return "globe"
        }
        if lower.contains("mac") || lower.contains("desktop") || lower.contains("laptop") {
            return "desktopcomputer"
        }
        return "iphone"
    }

    private var statusText: String {
        device.connected ? "Connected" : (device.hasRoute ? "Connecting" : "Paired")
    }

    private func subtitle(mask: UInt16?) -> String {
        guard let mask else { return statusText }
        return "\(statusText) · \(RemotePermissionControls.baselineLabel(for: mask))"
    }

    private func permission(_ bit: UInt16, mask: UInt16) -> Binding<Bool> {
        Binding(
            get: { mask & bit != 0 },
            set: { enabled in onUpdate(enabled ? mask | bit : mask & ~bit) }
        )
    }

    var body: some View {
        let saving = store.isSaving(deviceId: device.id)
        let mask = store.effectiveMask(for: device)
        VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 9) {
                ZStack {
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(Brand.raised)
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .strokeBorder(Brand.hairline, lineWidth: 1)
                        )
                    Image(systemName: iconName)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(device.connected ? Brand.accent : Brand.muted)
                }
                .frame(width: 28, height: 28)

                VStack(alignment: .leading, spacing: 2) {
                    Text(device.label)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(Brand.ink)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(device.label)

                    HStack(spacing: 5) {
                        LivePulseDot(
                            color: device.connected ? Brand.accent : Brand.muted,
                            size: 5,
                            active: device.connected
                        )
                        Text(subtitle(mask: supportsDeviceCaps ? mask : nil))
                            .font(.system(size: 10.5))
                            .foregroundStyle(device.connected ? Brand.accent : Brand.muted)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 4)

                Menu {
                    Button(role: .destructive, action: onRevoke) {
                        Label(isRevoking ? "Revoking…" : "Revoke access", systemImage: "trash")
                    }
                    .disabled(saving || isRevoking)
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(Brand.muted)
                        .frame(width: 24, height: 24)
                        .background(Brand.raised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(Brand.hairline, lineWidth: 1)
                        )
                        .contentShape(Rectangle())
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .disabled(saving || isRevoking)
                .accessibilityLabel("Device options for \(device.label)")
            }

            Rectangle()
                .fill(Brand.hairline)
                .frame(height: 1)

            if supportsDeviceCaps, let mask {
                RemotePermissionControls(
                    terminalKeyboard: permission(RemoteCapabilities.ptyWrite, mask: mask),
                    startSessions: permission(RemoteCapabilities.spawn, mask: mask),
                    baseMask: mask,
                    showHelperText: true,
                    showBaselineCaption: false,
                    isDisabled: saving || isRevoking,
                    isEpaper: device.isEpaper
                )
            } else {
                Text("Update the local daemon to see and change permissions.")
                    .font(.system(size: 10.5))
                    .foregroundStyle(Brand.muted)
            }

            if saving {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text("Saving…").foregroundStyle(Brand.muted)
                }
                .font(.system(size: 10.5))
            } else if let error = store.error(for: device.id) {
                Text(error)
                    .font(.system(size: 10.5))
                    .foregroundStyle(Brand.danger)
            }

            if store.mirrored(for: device.id) == false {
                Text("Saved on this Mac. Account sync is pending.")
                    .font(.system(size: 10.5))
                    .foregroundStyle(Brand.warning)
            }
        }
        .padding(10)
        .background(Brand.canvas, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(Brand.hairline, lineWidth: 1)
        )
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .contain)
    }
}
