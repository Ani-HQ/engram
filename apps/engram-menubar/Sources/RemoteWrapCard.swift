import SwiftUI

struct RemoteWrapCard: View {
    let status: RemoteWrapStatus?
    let isBusy: Bool
    let error: String?
    let onToggle: (Bool) -> Void
    let onRetry: () -> Void

    private var enabled: Bool { status?.isEnabled == true }
    private var noAgents: Bool { status?.agents != nil && status?.hasAvailableAgents == false }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Toggle(isOn: Binding(get: { enabled }, set: onToggle)) {
                Text("Auto-wrap CLI agents")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Brand.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .toggleStyle(.switch)
            .controlSize(.small)
            .tint(Brand.accent)
            .disabled(isBusy || status == nil || (noAgents && !enabled))

            if isBusy || (status == nil && error == nil) {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text(isBusy ? (enabled ? "Removing shims…" : "Installing shims…") : "Checking CLI agents…")
                }
            } else if let status {
                details(status)
            }
            if let error {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(error).foregroundStyle(Brand.danger)
                    Spacer(minLength: 0)
                    Button("Retry", action: onRetry)
                        .controlSize(.small)
                        .fixedSize()
                        .disabled(isBusy)
                }
            }
        }
        .font(.system(size: 11))
        .foregroundStyle(Brand.muted)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func details(_ status: RemoteWrapStatus) -> some View {
        if noAgents {
            Text("No supported CLI agents found.")
        } else if !enabled {
            Text("Run supported CLI agents through Edith in new terminal tabs on this Mac.")
        }
        if enabled && !status.displayAgents.isEmpty {
            Text(status.displayAgents.joined(separator: " · "))
                .foregroundStyle(Brand.ink)
            if status.shimDirectoryReady != false {
                Text("✓ Shims installed in \(status.shimDirectoryDisplay)")
            }
        }
        if enabled || status.shellRcConfigured {
            if status.shellRcConfigured {
                Text("✓ PATH configured in \(status.shellRCPath ?? "shell startup files")")
            } else {
                Text("PATH isn’t configured in shell startup files.")
                    .foregroundStyle(Brand.warning)
            }
            if let active = status.pathActiveInCurrentEnv {
                Text(active ? "The daemon’s PATH includes the shim directory." : "The daemon’s current PATH omits the shim directory.")
            }
        }
        if status.isPartiallyConfigured {
            Text(partialWarning(status)).foregroundStyle(Brand.warning)
        }
        if enabled {
            Text("Open a new terminal tab to use Edith. Already-running sessions are unchanged.")
        }
    }

    private func partialWarning(_ status: RemoteWrapStatus) -> String {
        if !status.modifiedAgentIds.isEmpty {
            let names = status.modifiedAgentIds.map(RemoteWrapStatus.friendlyAgentLabel(for:))
            return "Check modified shims for \(names.joined(separator: ", "))."
        }
        if status.shimDirectoryReady == false {
            return "The shim directory isn’t ready. Check \(status.shimDirectoryDisplay)."
        }
        if !enabled || status.displayAgents.isEmpty {
            return "Setup is incomplete. No installed shims were reported."
        }
        if !status.shellRcConfigured {
            return "Add \(status.shimDirectoryDisplay) to your shell’s PATH to use auto-wrap."
        }
        let missing = status.agents?.filter { $0.installed != $0.realBinary } ?? []
        let names = missing.map { RemoteWrapStatus.friendlyAgentLabel(for: $0.id) }
        return "Auto-wrap setup is incomplete for \(names.joined(separator: ", "))."
    }
}
