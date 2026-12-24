import SwiftUI

struct RemoteWrapCard: View {
    let status: RemoteWrapStatus?
    let isBusy: Bool
    let error: String?
    let onToggle: (Bool) -> Void
    let onRetry: () -> Void

    private var enabled: Bool { status?.isEnabled == true }
    private var noAgents: Bool { status?.agents != nil && status?.hasAvailableAgents == false }

    private var subtitle: String {
        if isBusy { return enabled ? "Removing shims…" : "Installing shims…" }
        if status == nil && error == nil { return "Checking CLI agents…" }
        if noAgents { return "No supported CLI agents found" }
        if enabled { return "Active in new terminal tabs" }
        return "Stream new terminal sessions automatically"
    }

    private var needsWarning: Bool {
        guard let status else { return false }
        return status.isPartiallyConfigured || (enabled && !status.shellRcConfigured)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 9) {
                ZStack {
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(Brand.raised)
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .strokeBorder(Brand.hairline, lineWidth: 1)
                        )
                    Image(systemName: "terminal.fill")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(enabled ? Brand.accent : Brand.muted)
                }
                .frame(width: 28, height: 28)

                VStack(alignment: .leading, spacing: 2) {
                    Text("Auto-wrap CLI agents")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(Brand.ink)
                    Text(subtitle)
                        .font(.system(size: 10.5))
                        .foregroundStyle(enabled && !needsWarning ? Brand.accent : Brand.muted)
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                if isBusy || (status == nil && error == nil) {
                    ProgressView().controlSize(.small)
                } else {
                    Toggle("Auto-wrap CLI agents", isOn: Binding(get: { enabled }, set: onToggle))
                        .labelsHidden()
                        .toggleStyle(.switch)
                        .controlSize(.small)
                        .tint(Brand.accent)
                        .disabled(isBusy || status == nil || (noAgents && !enabled))
                }
            }

            if let status, enabled, !status.displayAgents.isEmpty {
                WrapAgentChips(labels: status.displayAgents)
            }

            if let status, needsWarning {
                Text(partialWarning(status))
                    .font(.system(size: 10.5))
                    .foregroundStyle(Brand.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let error {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(error)
                        .font(.system(size: 10.5))
                        .foregroundStyle(Brand.danger)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    Button("Retry", action: onRetry)
                        .controlSize(.small)
                        .fixedSize()
                        .disabled(isBusy)
                }
            }
        }
        .padding(10)
        .background(Brand.canvas, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(Brand.hairline, lineWidth: 1)
        )
        .fixedSize(horizontal: false, vertical: true)
    }

    private func partialWarning(_ status: RemoteWrapStatus) -> String {
        if !status.modifiedAgentIds.isEmpty {
            let names = status.modifiedAgentIds.map(RemoteWrapStatus.friendlyAgentLabel(for:))
            return "Check modified shims for \(names.joined(separator: ", "))."
        }
        if status.shimDirectoryReady == false {
            return "Shim directory isn’t ready. Check \(status.shimDirectoryDisplay)."
        }
        if !enabled || status.displayAgents.isEmpty {
            return "Setup is incomplete. No installed shims were reported."
        }
        if !status.shellRcConfigured {
            return "Add \(status.shimDirectoryDisplay) to your shell PATH to enable auto-wrap."
        }
        let missing = status.agents?.filter { $0.installed != $0.realBinary } ?? []
        let names = missing.map { RemoteWrapStatus.friendlyAgentLabel(for: $0.id) }
        return "Setup incomplete for \(names.joined(separator: ", "))."
    }
}

private struct WrapAgentChips: View {
    let labels: [String]

    var body: some View {
        WrapChipFlow(spacing: 5) {
            ForEach(labels, id: \.self) { label in
                Text(label)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(Brand.ink)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Brand.raised, in: Capsule())
                    .overlay(Capsule().strokeBorder(Brand.hairline, lineWidth: 1))
            }
        }
    }
}

private struct WrapChipFlow: Layout {
    var spacing: CGFloat = 5

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var usedWidth: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > maxWidth {
                y += rowHeight + spacing
                x = 0
                rowHeight = 0
            }
            x += size.width + (x > 0 ? spacing : 0)
            usedWidth = max(usedWidth, x)
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: proposal.width ?? usedWidth, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                y += rowHeight + spacing
                x = bounds.minX
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}
