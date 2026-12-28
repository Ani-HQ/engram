import SwiftUI

struct RemoteDesktopBridgeCard: View {
    let enabled: Bool
    let accessibilityTrusted: Bool
    let screenLocked: Bool
    let detectedAppLabels: [String]
    let error: String?
    let onToggle: (Bool) -> Void
    let onGrantAccess: () -> Void
    let onCheckAgain: () -> Void

    @Environment(\.displayScale) private var scale

    private var needsPermission: Bool {
        enabled && !accessibilityTrusted
    }

    private var isPausedLocked: Bool {
        enabled && accessibilityTrusted && screenLocked
    }

    private var isActiveWithApps: Bool {
        enabled && accessibilityTrusted && !screenLocked && !detectedAppLabels.isEmpty
    }

    private var subtitle: String {
        if !enabled {
            return "Steer Antigravity, Cursor, Claude & ChatGPT"
        }
        if needsPermission {
            return "Accessibility permission required"
        }
        if isPausedLocked {
            return "Paused while Mac is locked"
        }
        if isActiveWithApps {
            let count = detectedAppLabels.count
            return count == 1 ? "Active · 1 app ready" : "Active · \(count) apps ready"
        }
        return "Ready · Open a supported desktop app"
    }

    private var subtitleColor: Color {
        if !enabled { return EdithBrand.muted }
        if needsPermission || isPausedLocked { return EdithBrand.warning }
        if isActiveWithApps { return EdithBrand.accent }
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
                    Image(systemName: "macwindow")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(isActiveWithApps ? EdithBrand.accent : (needsPermission || isPausedLocked ? EdithBrand.warning : EdithBrand.muted))
                }
                .frame(width: EdithTokens.Size.mark, height: EdithTokens.Size.mark)

                VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                    Text("Control desktop apps")
                        .font(EdithTokens.Typography.bodyMedium)
                        .foregroundStyle(EdithBrand.ink)
                    Text(subtitle)
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(subtitleColor)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Toggle("Control desktop apps", isOn: Binding(get: { enabled }, set: onToggle))
                    .labelsHidden()
                    .toggleStyle(EdithToggleStyle(showLabel: false))
            }

            if isActiveWithApps {
                WrapChipFlow(spacing: EdithTokens.Space.xs) {
                    ForEach(detectedAppLabels, id: \.self) { label in
                        EdithPill(label, tone: .neutral, shape: .chip)
                    }
                }
            }

            if needsPermission {
                EdithNotice(
                    tone: .warning,
                    title: "Allow Accessibility access",
                    message: "Enable Edith in System Settings → Privacy & Security → Accessibility to steer open desktop apps."
                ) {
                    HStack(spacing: EdithTokens.Space.xs) {
                        Spacer()
                        Button("Check again", action: onCheckAgain)
                            .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                        Button("Grant access", action: onGrantAccess)
                            .buttonStyle(EdithPrimaryButtonStyle(size: .compact))
                    }
                }
            }

            if let error, !error.isEmpty {
                EdithNotice(tone: .danger, title: "Desktop bridge error", message: error) {
                    HStack {
                        Spacer()
                        Button("Retry", action: onCheckAgain)
                            .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                    }
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}
