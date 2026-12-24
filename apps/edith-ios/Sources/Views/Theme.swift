import SwiftUI

/// Native counterparts of the paper, surface, sunken, ink, muted and hairline
/// tokens in web/design-system.css. Dynamic colors also follow in-app appearance.
enum Theme {
    private static func adaptive(_ light: Int, _ dark: Int) -> Color {
        Color(uiColor: UIColor { traits in
            let rgb = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255,
                           blue: CGFloat(rgb & 255) / 255, alpha: 1)
        })
    }
    static let paper = Color("ds-paper")
    static let surface = Color("ds-surface")
    static let sunken = Color("ds-surface-sunken")
    static let ink = Color("ds-ink")
    static let muted = Color("ds-muted")
    static let line = Color("ds-line")
    static let accent = adaptive(0x059669, 0x10b981)
    static let accentInk = Color("ds-accent-ink")
    static let success = Color("ds-success")
    static let danger = Color("ds-danger")
    static let warning = Color("ds-warning")
    static let mono = Font.system(.footnote, design: .monospaced)
}

enum BrandCatalog {
    struct Match: Equatable {
        let assetName: String
        let isMono: Bool
    }

    private static let rules: [(tokens: [String], match: Match)] = [
        (["grok-bot", "grokbot", "grok bot"], Match(assetName: "brand-grok-bot", isMono: true)),
        (["grok"], Match(assetName: "brand-grok", isMono: true)),
        (["claude-code", "claude code", "claude-desktop", "claude desktop", "claude"], Match(assetName: "brand-claude", isMono: false)),
        (["antigravity", "agy"], Match(assetName: "brand-antigravity", isMono: false)),
        (["codex"], Match(assetName: "brand-codex", isMono: false)),
        (["cursor"], Match(assetName: "brand-cursor", isMono: true)),
        (["gemini-cli", "gemini cli", "gemini"], Match(assetName: "brand-gemini", isMono: false)),
        (["openclaw", "open-claw", "openclaw-gateway"], Match(assetName: "brand-openclaw", isMono: false)),
        (["devin"], Match(assetName: "brand-devin", isMono: false)),
        (["windsurf"], Match(assetName: "brand-windsurf", isMono: true)),
        (["muse"], Match(assetName: "brand-muse", isMono: false)),
        (["instinct"], Match(assetName: "brand-instinct", isMono: false)),
        (["hermesagent", "hermes"], Match(assetName: "brand-hermesagent", isMono: true)),
        (["opencode", "open-code"], Match(assetName: "brand-opencode", isMono: true)),
        (["cline"], Match(assetName: "brand-cline", isMono: true)),
        (["goose"], Match(assetName: "brand-goose", isMono: true)),
        (["amp"], Match(assetName: "brand-amp", isMono: false)),
        (["githubcopilot", "copilot"], Match(assetName: "brand-githubcopilot", isMono: true)),
        (["vscode", "vs code", "vs-code"], Match(assetName: "brand-vscode", isMono: false)),
        (["aider"], Match(assetName: "brand-aider", isMono: true)),
        (["augment"], Match(assetName: "brand-augment", isMono: true)),
        (["roo"], Match(assetName: "brand-roo", isMono: true)),
        (["kilocode", "kilo"], Match(assetName: "brand-kilocode", isMono: true)),
        (["qwen"], Match(assetName: "brand-qwen", isMono: false)),
        (["kiro"], Match(assetName: "brand-kiro", isMono: false)),
        (["zed"], Match(assetName: "brand-zed", isMono: true)),
        (["warp"], Match(assetName: "brand-warp", isMono: false)),
        (["junie"], Match(assetName: "brand-junie", isMono: false)),
        (["trae"], Match(assetName: "brand-trae", isMono: false)),
        (["openai", "chatgpt"], Match(assetName: "brand-openai", isMono: true)),
    ]

    static func resolve(_ raw: String?) -> Match? {
        guard let normalized = raw?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased(),
              !normalized.isEmpty else { return nil }
        for (tokens, match) in rules {
            if tokens.contains(where: { normalized == $0 || normalized.hasPrefix($0) || normalized.contains($0) }) {
                return match
            }
        }
        return nil
    }
}

struct BrandMark: View {
    let name: String?
    var size: CGFloat = 40
    var fallbackGlyph: String = "terminal"

    var body: some View {
        let radius = round(size * 0.28)
        let inner = size * 0.56
        ZStack {
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .fill(Theme.paper)
            if let match = BrandCatalog.resolve(name) {
                Image(match.assetName)
                    .renderingMode(match.isMono ? .template : .original)
                    .resizable()
                    .scaledToFit()
                    .foregroundStyle(Theme.ink)
                    .frame(width: inner, height: inner)
            } else {
                Glyph(fallbackGlyph, size: size * 0.45)
                    .foregroundStyle(Theme.muted)
            }
        }
        .frame(width: size, height: size)
        .overlay {
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .strokeBorder(Theme.line, lineWidth: 0.75)
        }
        .accessibilityHidden(true)
    }
}

struct Glyph: View {
    let name: String
    let size: CGFloat

    init(_ name: String, size: CGFloat = 20) {
        self.name = name
        self.size = size
    }

    var body: some View {
        Image(name).renderingMode(.template).resizable().scaledToFit()
            .frame(width: size, height: size).accessibilityHidden(true)
    }
}

struct PrimaryAction: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.headline)
            .foregroundStyle(enabled ? Theme.accentInk : Theme.muted)
            .frame(maxWidth: .infinity, minHeight: 52)
            .background(enabled ? Theme.accent : Theme.line, in: RoundedRectangle(cornerRadius: 14))
            .brightness(configuration.isPressed ? -0.08 : 0)
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.985 : 1)
    }
}

struct DestructiveAction: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.headline)
            .foregroundStyle(enabled ? Theme.danger : Theme.muted)
            .frame(maxWidth: .infinity, minHeight: 52)
            .background(enabled ? Theme.danger.opacity(0.09) : Theme.sunken, in: RoundedRectangle(cornerRadius: 14))
            .overlay {
                RoundedRectangle(cornerRadius: 14)
                    .strokeBorder(enabled ? Theme.danger.opacity(0.28) : Theme.line)
            }
            .brightness(configuration.isPressed ? -0.04 : 0)
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.985 : 1)
    }
}

struct RichInlineText: View {
    let text: String

    init(_ text: String) {
        self.text = text
    }

    private var rendered: Text {
        if let attributed = try? AttributedString(
            markdown: text,
            options: AttributedString.MarkdownParsingOptions(
                interpretedSyntax: .inlineOnlyPreservingWhitespace
            )
        ) {
            return Text(attributed)
        }
        return Text(text)
    }

    var body: some View {
        rendered
            .font(.body)
            .lineSpacing(3)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
    }
}

struct ConnectionPill: View {
    let state: EdithRelaySession.State
    let paired: Bool

    var body: some View {
        HStack(spacing: 6) {
            if state == .connecting || state == .retrying {
                ProgressView().controlSize(.mini)
            } else {
                Circle().fill(state == .connected ? Theme.accent : Theme.muted)
                    .frame(width: 7, height: 7)
            }
            Text(paired ? state.rawValue : "Not paired").font(.caption.weight(.medium))
        }
        .foregroundStyle(state == .connected ? Theme.success : Theme.muted)
        .padding(.horizontal, 12).padding(.vertical, 7)
        .background(state == .connected ? Theme.accent.opacity(0.12) : Theme.sunken, in: Capsule())
        .accessibilityElement(children: .combine)
    }
}

extension View {
    func panel(_ background: Color = Theme.surface, padding: CGFloat = 16) -> some View {
        self.padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(background, in: RoundedRectangle(cornerRadius: 16))
            .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Theme.line) }
    }
}

struct InlineLoader: View {
    let text: String
    var centered = false

    init(_ text: String, centered: Bool = false) {
        self.text = text
        self.centered = centered
    }

    var body: some View {
        HStack(spacing: 10) {
            ProgressView()
                .controlSize(.small)
                .tint(Theme.accent)
            Text(text)
                .font(.subheadline)
                .foregroundStyle(Theme.muted)
        }
        .frame(maxWidth: centered ? .infinity : nil, alignment: centered ? .center : .leading)
        .accessibilityElement(children: .combine)
    }
}

struct Notice: View {
    let text: String
    var icon = "circle-alert"
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Glyph(icon, size: 18).foregroundStyle(Theme.warning)
            VStack(alignment: .leading, spacing: 8) {
                Text(text).font(.callout).fixedSize(horizontal: false, vertical: true)
                if let actionTitle, let action {
                    Button(actionTitle, action: action)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.accent)
                        .buttonStyle(.plain)
                        .contentShape(Rectangle())
                }
            }
        }
        .panel(Theme.warning.opacity(0.08))
    }
}
