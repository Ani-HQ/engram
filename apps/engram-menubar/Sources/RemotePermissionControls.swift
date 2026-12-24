import SwiftUI

struct RemotePermissionControls: View {
    @Binding var terminalKeyboard: Bool
    @Binding var startSessions: Bool
    var baseMask = RemoteCapabilities.baseline
    var showHelperText = false
    var isDisabled = false
    var isEpaper = false

    // A host can restrict a paired device to fewer than the default grants.
    private var caption: String {
        switch baseMask & RemoteCapabilities.baseline {
        case RemoteCapabilities.baseline: "View, approve & steer"
        case RemoteCapabilities.view | RemoteCapabilities.decide: "View & approve"
        case RemoteCapabilities.view | RemoteCapabilities.steer: "View & steer"
        default: "View"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(caption)
                .foregroundStyle(Brand.muted)
            permission("Terminal keyboard", value: $terminalKeyboard, help: "Type directly into live terminals.")
            permission("Start sessions", value: $startSessions, help: "Request new agent sessions on this Mac.")
            if isEpaper {
                Text("These additional permissions aren’t available on e-paper displays.")
                    .foregroundStyle(Brand.muted)
            }
        }
        .font(.system(size: 11))
        .fixedSize(horizontal: false, vertical: true)
    }

    private func permission(_ title: String, value: Binding<Bool>, help: String) -> some View {
        Toggle(isOn: isEpaper ? .constant(false) : value) {
            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(.system(size: 11.5))
                    .foregroundStyle(Brand.ink)
                if showHelperText && !isEpaper {
                    Text(help)
                        .font(.system(size: 10.5))
                        .foregroundStyle(Brand.muted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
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
        VStack(alignment: .leading, spacing: 5) {
            if permissions.supportsDeviceCaps {
                RemotePermissionControls(
                    terminalKeyboard: $permissions.terminalKeyboard,
                    startSessions: $permissions.startSessions,
                    showHelperText: true,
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
