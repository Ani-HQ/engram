import SwiftUI

struct IdeBridgeEntry: Decodable, Identifiable, Equatable {
    let id: String
    let label: String
    let installed: Bool
    let connected: Bool
    let detected: Bool?
    let version: String?
    let error: String?

    init(
        id: String,
        label: String? = nil,
        installed: Bool,
        connected: Bool = false,
        detected: Bool? = true,
        version: String? = nil,
        error: String? = nil
    ) {
        self.id = id
        self.label = label ?? Self.friendlyLabel(for: id)
        self.installed = installed
        self.connected = connected
        self.detected = detected
        self.version = version
        self.error = error
    }

    private enum CodingKeys: String, CodingKey {
        case id, ide, label, installed, connected, detected, version, error
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawID = try c.decodeIfPresent(String.self, forKey: .ide)
            ?? c.decode(String.self, forKey: .id)
        id = rawID
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? Self.friendlyLabel(for: rawID)
        installed = try c.decodeIfPresent(Bool.self, forKey: .installed) ?? false
        connected = try c.decodeIfPresent(Bool.self, forKey: .connected) ?? false
        detected = try c.decodeIfPresent(Bool.self, forKey: .detected)
        version = try c.decodeIfPresent(String.self, forKey: .version)
        error = try c.decodeIfPresent(String.self, forKey: .error)
    }

    static func friendlyLabel(for id: String) -> String {
        switch id.lowercased() {
        case "cursor": "Cursor"
        case "antigravity", "agy": "Antigravity"
        case "vscode", "vs-code", "code": "VS Code"
        default: id
        }
    }
}

struct IdeBridgeStatus: Decodable, Equatable {
    let ok: Bool?
    let ides: [IdeBridgeEntry]?
    let cursor: IdeBridgeEntry?
    let antigravity: IdeBridgeEntry?
    let vscode: IdeBridgeEntry?
    let error: String?

    init(
        ok: Bool? = true,
        ides: [IdeBridgeEntry]? = nil,
        cursor: IdeBridgeEntry? = nil,
        antigravity: IdeBridgeEntry? = nil,
        vscode: IdeBridgeEntry? = nil,
        error: String? = nil
    ) {
        self.ok = ok
        self.ides = ides
        self.cursor = cursor
        self.antigravity = antigravity
        self.vscode = vscode
        self.error = error
    }

    var entries: [IdeBridgeEntry] {
        let source: [IdeBridgeEntry]
        if let ides, !ides.isEmpty {
            source = ides
        } else {
            var keyed: [IdeBridgeEntry] = []
            if let cursor { keyed.append(cursor) }
            if let antigravity { keyed.append(antigravity) }
            if let vscode { keyed.append(vscode) }
            source = keyed
        }
        guard !source.isEmpty else {
            return [
                IdeBridgeEntry(id: "cursor", installed: false, detected: false),
                IdeBridgeEntry(id: "antigravity", installed: false, detected: false),
                IdeBridgeEntry(id: "vscode", installed: false, detected: false),
            ]
        }
        return source
    }

    var installedCount: Int {
        entries.filter(\.installed).count
    }

    var hasAnyInstalled: Bool {
        installedCount > 0
    }
}

struct RemoteIdeBridgeCard: View {
    let status: IdeBridgeStatus?
    let isBusy: Bool
    let unavailable: Bool
    let error: String?
    let onInstall: () -> Void
    let onRetry: () -> Void

    @Environment(\.displayScale) private var scale

    private var hasAnyInstalled: Bool { status?.hasAnyInstalled == true }
    private var isLoadingStatus: Bool { status == nil && error == nil && !unavailable }

    private var subtitle: String {
        if isBusy { return "Installing bridge extension…" }
        if isLoadingStatus { return "Checking IDE extensions…" }
        if unavailable { return "Requires an updated Edith app" }
        if error != nil { return "Couldn’t verify IDE bridge" }
        if let status, status.hasAnyInstalled {
            let connected = status.entries.filter(\.connected).count
            if connected > 0 {
                return "Connected in \(connected) IDE\(connected == 1 ? "" : "s")"
            }
            let count = status.installedCount
            return "Installed in \(count) IDE\(count == 1 ? "" : "s")"
        }
        return "Connect Cursor, Antigravity & VS Code"
    }

    private var subtitleColor: Color {
        if isBusy || isLoadingStatus || unavailable { return EdithBrand.muted }
        if error != nil { return EdithBrand.danger }
        if hasAnyInstalled { return EdithBrand.accent }
        return EdithBrand.muted
    }

    private var buttonTitle: String {
        hasAnyInstalled ? "Reinstall" : "Enable"
    }

    private var buttonDisabled: Bool {
        isBusy || unavailable || status == nil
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
                    Image(systemName: "chevron.left.forwardslash.chevron.right")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(hasAnyInstalled && !unavailable ? EdithBrand.accent : EdithBrand.muted)
                }
                .frame(width: EdithTokens.Size.mark, height: EdithTokens.Size.mark)

                VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                    Text("IDE bridge")
                        .font(EdithTokens.Typography.bodyMedium)
                        .foregroundStyle(EdithBrand.ink)
                        .lineLimit(1)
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
                    .frame(width: 58, height: 26, alignment: .center)
                } else if !unavailable {
                    capsuleActionButton(
                        title: buttonTitle,
                        accent: !hasAnyInstalled,
                        disabled: buttonDisabled,
                        action: onInstall
                    )
                }
            }

            if let status, !unavailable {
                VStack(spacing: EdithTokens.Space.xs) {
                    ForEach(status.entries) { entry in
                        ideRow(entry, hairline: hairline)
                    }
                }
            }

            if let error, !unavailable {
                EdithNotice(tone: .danger, title: "IDE bridge error", message: error) {
                    HStack {
                        Spacer()
                        capsuleActionButton(
                            title: "Retry",
                            accent: false,
                            disabled: isBusy,
                            action: onRetry
                        )
                    }
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func ideRow(_ entry: IdeBridgeEntry, hairline: CGFloat) -> some View {
        let stateLabel: String = {
            if let entryError = entry.error, !entryError.isEmpty { return "Error" }
            if entry.connected { return "Connected" }
            if entry.installed { return entry.version.map { "Installed · v\($0)" } ?? "Installed" }
            if entry.detected == false { return "Not detected" }
            return "Not installed"
        }()

        let dotColor: Color = {
            if let entryError = entry.error, !entryError.isEmpty { return EdithBrand.danger }
            if entry.connected || entry.installed { return EdithBrand.success }
            return EdithBrand.muted.opacity(0.45)
        }()

        let stateColor: Color = {
            if let entryError = entry.error, !entryError.isEmpty { return EdithBrand.danger }
            if entry.connected || entry.installed { return EdithBrand.accentText }
            return EdithBrand.muted
        }()

        return HStack(spacing: EdithTokens.Space.xs) {
            Circle()
                .fill(dotColor)
                .frame(width: 6, height: 6)
            Text(entry.label)
                .font(EdithTokens.Typography.metadata)
                .foregroundStyle(EdithBrand.ink)
                .lineLimit(1)
            Spacer(minLength: EdithTokens.Space.xs)
            Text(stateLabel)
                .font(EdithTokens.Typography.metadata)
                .foregroundStyle(stateColor)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
        }
        .padding(.horizontal, EdithTokens.Space.sm)
        .padding(.vertical, 5)
        .background(EdithBrand.surface, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
        )
    }

    private func capsuleActionButton(
        title: String,
        accent: Bool,
        disabled: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Text(title)
                .font(EdithTokens.Typography.compact)
                .foregroundStyle(disabled ? EdithBrand.muted : (accent ? EdithBrand.accentInk : EdithBrand.ink))
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.horizontal, 12)
                .frame(height: 26)
                .background(
                    disabled ? EdithBrand.sunken : (accent ? EdithBrand.accent : EdithBrand.surface),
                    in: Capsule()
                )
                .overlay(
                    Capsule()
                        .strokeBorder(
                            disabled ? EdithBrand.hairline : (accent ? EdithBrand.accent : EdithBrand.inputBorder.opacity(0.65)),
                            lineWidth: 1
                        )
                )
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: true)
        .disabled(disabled)
    }
}
