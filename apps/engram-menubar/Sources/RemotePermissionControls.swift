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
        VStack(alignment: .leading, spacing: EdithTokens.Space.xs) {
            if showBaselineCaption {
                Text(caption)
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            permission(
                "Terminal keyboard",
                icon: "terminal",
                value: $terminalKeyboard,
                help: "Type in live terminals"
            )
            permission(
                "Start sessions",
                icon: "plus.app",
                value: $startSessions,
                help: "Launch agents on this Mac"
            )
            if isEpaper {
                Text("Extra permissions unavailable on e-paper.")
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, EdithTokens.Space.xxs)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func permission(_ title: String, icon: String, value: Binding<Bool>, help: String) -> some View {
        Toggle(isOn: isEpaper ? .constant(false) : value) {
            HStack(alignment: .center, spacing: EdithTokens.Space.sm) {
                Image(systemName: icon)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(EdithBrand.muted)
                    .frame(width: EdithTokens.Size.icon, alignment: .center)
                VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                    Text(title)
                        .font(EdithTokens.Typography.bodyMedium)
                        .foregroundStyle(EdithBrand.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    if showHelperText && !isEpaper {
                        Text(help)
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .toggleStyle(EdithToggleStyle())
        .disabled(isDisabled || isEpaper)
        .help(help)
    }
}

struct PendingPairControls: View {
    @ObservedObject var permissions: PendingPairPermissions
    let isDisabled: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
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
                Text("Update Edith on this Mac for extra permissions.")
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let error = permissions.error {
                EdithNotice(tone: .danger, title: error)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}
