import SwiftUI

struct RemotePermissionControls: View {
    @Binding var terminalKeyboard: Bool
    @Binding var startSessions: Bool
    var baseMask = RemoteCapabilities.baseline
    var showHelperText = false
    var showBaselineCaption = true
    var isDisabled = false
    var isEpaper = false

    // A host can restrict a paired device to fewer than the default grants.
    private var caption: String {
        Self.baselineLabel(for: baseMask)
    }

    static func baselineLabel(for mask: UInt16) -> String {
        switch mask & RemoteCapabilities.baseline {
        case RemoteCapabilities.baseline: "View, approve & steer"
        case RemoteCapabilities.view | RemoteCapabilities.decide: "View & approve"
        case RemoteCapabilities.view | RemoteCapabilities.steer: "View & steer"
        default: "View"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if showBaselineCaption {
                Text(caption)
                    .font(.system(size: 10.5))
                    .foregroundStyle(Brand.muted)
            }
            permission(
                "Terminal keyboard",
                icon: "terminal",
                value: $terminalKeyboard,
                help: "Type directly into live terminals"
            )
            permission(
                "Start sessions",
                icon: "plus.app",
                value: $startSessions,
                help: "Launch new agent sessions on this Mac"
            )
            if isEpaper {
                Text("These additional permissions aren’t available on e-paper displays.")
                    .font(.system(size: 10.5))
                    .foregroundStyle(Brand.muted)
            }
        }
        .font(.system(size: 11))
        .fixedSize(horizontal: false, vertical: true)
    }

    private func permission(_ title: String, icon: String, value: Binding<Bool>, help: String) -> some View {
        Toggle(isOn: isEpaper ? .constant(false) : value) {
            HStack(spacing: 7) {
                Image(systemName: icon)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(Brand.muted)
                    .frame(width: 14, alignment: .center)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(Brand.ink)
                    if showHelperText && !isEpaper {
                        Text(help)
                            .font(.system(size: 10))
                            .foregroundStyle(Brand.muted)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .toggleStyle(.switch)
        .controlSize(.small)
        .tint(Brand.accent)
        .disabled(isDisabled || isEpaper)
        .help(help)
    }
}

struct PendingPairControls: View {
    @ObservedObject var permissions: PendingPairPermissions
    let isDisabled: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if permissions.supportsDeviceCaps {
                RemotePermissionControls(
                    terminalKeyboard: $permissions.terminalKeyboard,
                    startSessions: $permissions.startSessions,
                    showHelperText: true,
                    showBaselineCaption: true,
                    isDisabled: isDisabled || permissions.submitting,
                    isEpaper: permissions.isEpaper
                )
            } else {
                Text("Update the local daemon to choose additional permissions.")
                    .foregroundStyle(Brand.muted)
            }
            if let error = permissions.error {
                Text(error).foregroundStyle(Brand.danger)
            }
        }
        .font(.system(size: 11))
        .fixedSize(horizontal: false, vertical: true)
    }
}
