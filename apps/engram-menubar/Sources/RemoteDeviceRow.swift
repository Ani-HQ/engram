import SwiftUI

struct RemoteDeviceRow: View {
    let device: PairedRemoteDevice
    @ObservedObject var store: RemoteCapsStore
    let supportsDeviceCaps: Bool
    let isRevoking: Bool
    let onUpdate: (UInt16) -> Void
    let onRevoke: () -> Void

    @Environment(\.displayScale) private var scale
    @Environment(\.edithRenderContext) private var renderContext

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

    private var statusTone: EdithPill.Tone {
        device.connected ? .success : .neutral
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
        let hairline = 1 / max(1, scale)

        EdithCard(fill: .raised, tone: .neutral, padding: EdithTokens.Space.md, spacing: EdithTokens.Space.sm) {
            HStack(alignment: .top, spacing: EdithTokens.Space.sm) {
                ZStack {
                    RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                        .fill(EdithBrand.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                                .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                        )
                    Image(systemName: iconName)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(device.connected ? EdithBrand.accent : EdithBrand.muted)
                }
                .frame(width: EdithTokens.Size.mark, height: EdithTokens.Size.mark)

                VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                    HStack(alignment: .center, spacing: EdithTokens.Space.xs) {
                        Text(device.label)
                            .font(EdithTokens.Typography.bodyMedium)
                            .foregroundStyle(EdithBrand.ink)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                            .help(device.label)
                        Spacer(minLength: EdithTokens.Space.xs)
                        EdithPill(statusText, tone: statusTone, shape: .capsule, showDot: true)
                    }

                    if supportsDeviceCaps, let mask {
                        Text(RemotePermissionControls.baselineLabel(for: mask))
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                let menuIcon = Image(systemName: "ellipsis")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(EdithBrand.muted)
                    .frame(width: EdithTokens.Size.control, height: EdithTokens.Size.control)
                    .background(EdithBrand.surface, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous)
                            .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                    )
                    .contentShape(Rectangle())

                if renderContext.frozen {
                    menuIcon
                        .accessibilityLabel("Device options for \(device.label)")
                } else {
                    Menu {
                        Button(role: .destructive, action: onRevoke) {
                            Label(isRevoking ? "Revoking…" : "Revoke access", systemImage: "trash")
                        }
                        .disabled(saving || isRevoking)
                    } label: {
                        menuIcon
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .disabled(saving || isRevoking)
                    .accessibilityLabel("Device options for \(device.label)")
                }
            }

            EdithHairline()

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
                Text("Update Edith on this Mac to manage permissions.")
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if saving {
                HStack(spacing: EdithTokens.Space.sm) {
                    EdithPixelLoader(variant: .dots, size: EdithTokens.Size.loader, label: "Saving permissions", accessible: false)
                    Text("Saving…")
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)
                }
            } else if let error = store.error(for: device.id) {
                EdithNotice(tone: .danger, title: error)
            }

            if store.mirrored(for: device.id) == false {
                EdithNotice(
                    tone: .warning,
                    title: "Saved on this Mac · Account sync pending."
                )
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .contain)
    }
}
