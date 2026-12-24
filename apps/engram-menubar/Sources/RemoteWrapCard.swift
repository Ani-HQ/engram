import SwiftUI

struct RemoteWrapCard: View {
    let status: RemoteWrapStatus?
    let isBusy: Bool
    let error: String?
    let onToggle: (Bool) -> Void
    let onRetry: () -> Void

    @Environment(\.displayScale) private var scale

    private var enabled: Bool { status?.isEnabled == true }
    private var noAgents: Bool { status?.agents != nil && status?.hasAvailableAgents == false }

    private var needsWarning: Bool {
        guard let status else { return false }
        return status.isPartiallyConfigured || (enabled && !status.shellRcConfigured)
    }

    private var isLoadingStatus: Bool {
        status == nil && error == nil
    }

    // Precedence: busy > loading > error > partial > noAgents > confirmed enabled > available disabled
    private var subtitle: String {
        if isBusy { return enabled ? "Removing shims…" : "Installing shims…" }
        if isLoadingStatus { return "Checking CLI agents…" }
        if error != nil { return "Couldn’t verify auto-wrap" }
        if needsWarning { return "Setup incomplete" }
        if noAgents { return "No supported CLI agents found" }
        if enabled { return "Configured for new tabs" }
        return "Stream new terminal sessions"
    }

    private var subtitleColor: Color {
        if isBusy || isLoadingStatus { return EdithBrand.muted }
        if error != nil { return EdithBrand.danger }
        if needsWarning { return EdithBrand.warning }
        if enabled && !noAgents { return EdithBrand.accent }
        return EdithBrand.muted
    }

    var body: some View {
        let hairline = 1 / max(1, scale)

        EdithCard(fill: .raised, tone: .neutral, padding: EdithTokens.Space.md, spacing: EdithTokens.Space.sm) {
            HStack(alignment: .center, spacing: EdithTokens.Space.sm) {
                ZStack {
                    RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                        .fill(EdithBrand.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                                .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                        )
                    Image(systemName: "terminal")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(enabled && !needsWarning ? EdithBrand.accent : EdithBrand.muted)
                }
                .frame(width: EdithTokens.Size.mark, height: EdithTokens.Size.mark)

                VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                    Text("Auto-wrap CLI agents")
                        .font(EdithTokens.Typography.bodyMedium)
                        .foregroundStyle(EdithBrand.ink)
                    Text(subtitle)
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(subtitleColor)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if isBusy || isLoadingStatus {
                    EdithPixelLoader(
                        variant: isBusy ? .drive : .dots,
                        size: EdithTokens.Size.loader,
                        label: subtitle
                    )
                    .frame(width: 34, height: EdithTokens.Size.control, alignment: .center)
                } else {
                    Toggle("Auto-wrap CLI agents", isOn: Binding(get: { enabled }, set: onToggle))
                        .labelsHidden()
                        .toggleStyle(EdithToggleStyle(showLabel: false))
                        .disabled(isBusy || status == nil || (noAgents && !enabled))
                }
            }

            if let status, enabled, !status.displayAgents.isEmpty {
                WrapAgentChips(labels: status.displayAgents)
            }

            if let status, needsWarning {
                EdithNotice(
                    tone: .warning,
                    title: "Auto-wrap needs attention",
                    message: partialWarning(status)
                )
            }

            if let error {
                EdithNotice(tone: .danger, title: "Auto-wrap error", message: error) {
                    HStack {
                        Spacer()
                        Button("Retry", action: onRetry)
                            .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                            .disabled(isBusy)
                    }
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func partialWarning(_ status: RemoteWrapStatus) -> String {
        if !status.modifiedAgentIds.isEmpty {
            let names = status.modifiedAgentIds.map(RemoteWrapStatus.friendlyAgentLabel(for:))
            return "Check modified shims for \(names.joined(separator: ", "))."
        }
        if status.shimDirectoryReady == false {
            return "Check shim directory \(status.shimDirectoryDisplay)."
        }
        if !enabled || status.displayAgents.isEmpty {
            return "No installed shims reported."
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
        WrapChipFlow(spacing: EdithTokens.Space.xs) {
            ForEach(labels, id: \.self) { label in
                EdithPill(label, tone: .neutral, shape: .chip)
            }
        }
    }
}

struct WrapChipFlow: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var usedWidth: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            let needed = x > 0 ? spacing + size.width : size.width
            if x > 0 && x + needed > maxWidth {
                y += rowHeight + spacing
                x = 0
                rowHeight = 0
            }
            x += (x > 0 ? spacing : 0) + size.width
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
