import SwiftUI
import UIKit

// MARK: - Layout, Radius, Sizing & Motion Constants

/// Canonical layout, radius, sizing and motion scale for the Edith iOS app.
/// Mirrors `web/design-system.css` while adapting touch targets and springs for iOS.
enum DS {
    // MARK: Spacing (4pt grid)
    static let s0_5: CGFloat = 2
    static let s1: CGFloat = 4
    static let s2: CGFloat = 8
    static let s3: CGFloat = 12
    static let s4: CGFloat = 16
    static let s5: CGFloat = 20
    static let s6: CGFloat = 24
    static let s8: CGFloat = 32
    static let s10: CGFloat = 40
    static let s12: CGFloat = 48

    // MARK: Corner Radii (always use `.continuous`)
    /// Compact chips, code tags, inline badges.
    static let rChip: CGFloat = 6
    /// Form fields, quick keys, nested code blocks inside cards.
    static let rControl: CGFloat = 10
    /// Action buttons (primary, secondary, destructive) and nested cards.
    static let rButton: CGFloat = 12
    /// Standard cards and content groups.
    static let rCard: CGFloat = 14
    /// Primary outer panels and grouped list containers.
    static let rPanel: CGFloat = 16
    /// Large full-width CTA pill/rounded buttons (52pt height).
    static let rCTA: CGFloat = 14
    /// Floating composer bars (`SteerBar`).
    static let rBar: CGFloat = 24
    /// Capsules and pills.
    static let rPill: CGFloat = 999

    // MARK: Stroke Widths
    static let dividerWidth: CGFloat = 0.5
    static let hairline: CGFloat = 0.75
    static let borderWidth: CGFloat = 1
    static let focusWidth: CGFloat = 1.5

    // MARK: Sizing & Touch Targets
    static let minTap: CGFloat = 44
    static let ctaHeight: CGFloat = 52
    static let maxContentWidth: CGFloat = 720
    static let markXS: CGFloat = 20
    static let markSM: CGFloat = 28
    static let markMD: CGFloat = 34
    static let markLG: CGFloat = 40
    static let markXL: CGFloat = 56
    static let iconSM: CGFloat = 14
    static let iconMD: CGFloat = 18
    static let iconLG: CGFloat = 20

    // MARK: Motion Curves
    /// Tactile button / row press feedback.
    static let springPress = Animation.spring(response: 0.24, dampingFraction: 0.78)
    /// State changes, card reveals, disclosure flips, tab swaps.
    static let springContent = Animation.spring(response: 0.32, dampingFraction: 0.86)
    /// Fast color/border feedback (120ms).
    static let fast = Animation.easeOut(duration: 0.12)
    /// Standard transition duration (180ms).
    static let base = Animation.easeOut(duration: 0.18)
    /// Gentle pulse for genuinely active/live status indicators only.
    static let pulse = Animation.easeInOut(duration: 1.35).repeatForever(autoreverses: true)
    /// Scale factor for pressed tactile controls (no opacity flash).
    static let pressScale: CGFloat = 0.985
}

// MARK: - Semantic Color & Typography Tokens

/// Native counterparts of the semantic palette in `web/design-system.css`.
/// Asset-backed tokens (`ds-*`) are exported by `prepare-assets.sh`; extended
/// tokens resolve adaptively in both Light and Dark mode and follow in-app appearance.
enum Theme {
    private static func adaptive(_ light: Int, _ dark: Int, alpha: CGFloat = 1) -> Color {
        Color(uiColor: UIColor { traits in
            let rgb = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat((rgb >> 16) & 255) / 255,
                green: CGFloat((rgb >> 8) & 255) / 255,
                blue: CGFloat(rgb & 255) / 255,
                alpha: alpha
            )
        })
    }

    private static func adaptiveAlpha(
        lightHex: Int,
        lightAlpha: CGFloat,
        darkHex: Int,
        darkAlpha: CGFloat
    ) -> Color {
        Color(uiColor: UIColor { traits in
            let isDark = traits.userInterfaceStyle == .dark
            let rgb = isDark ? darkHex : lightHex
            let alpha = isDark ? darkAlpha : lightAlpha
            return UIColor(
                red: CGFloat((rgb >> 16) & 255) / 255,
                green: CGFloat((rgb >> 8) & 255) / 255,
                blue: CGFloat(rgb & 255) / 255,
                alpha: alpha
            )
        })
    }

    // Core canvas & surfaces (Light / Dark)
    static let paper = Color("ds-paper")                         // #fafbfa / #111313
    static let surface = Color("ds-surface")                     // #ffffff / #181b1a
    static let surfaceRaised = adaptive(0xf3f5f4, 0x151918)      // #f3f5f4 / #151918
    static let surfaceInset = adaptive(0xf4f6f5, 0x131615)       // #f4f6f5 / #131615
    static let surfaceField = adaptive(0xf1f4f2, 0x1e2220)       // #f1f4f2 / #1e2220
    static let surfaceHover = adaptive(0xe6ebe8, 0x242927)       // #e6ebe8 / #242927
    static let sunken = Color("ds-surface-sunken")               // #eef1ef / #0c0e0d

    // Text & ink hierarchy
    static let ink = Color("ds-ink")                             // #111615 / #ededed
    static let muted = Color("ds-muted")                         // #525e5a / #a1aaa6
    static let ink3 = adaptive(0x5b6762, 0x89948f)               // #5b6762 / #89948f

    // Hairlines & boundaries
    static let line = Color("ds-line")                           // #e3e8e5 / #2c3230
    static let lineSoft = adaptive(0xedf1ef, 0x222725)           // #edf1ef / #222725
    static let hairlineStrong = adaptive(0xcdd5d1, 0x343c39)     // #cdd5d1 / #343c39
    static let inputBorder = adaptive(0x899690, 0x65716b)        // #899690 / #65716b

    // Brand accent — canonical Edith emerald/mint (WCAG AA+ in both modes)
    static let accent = adaptive(0x0f7a53, 0x77d9ad)             // #0f7a53 / #77d9ad
    static let accentInk = Color("ds-accent-ink")                // #ffffff / #10261b
    static let accentHover = adaptive(0x0b6343, 0x8fe3bd)        // #0b6343 / #8fe3bd
    static let accentPress = adaptive(0x085036, 0x6bc89e)        // #085036 / #6bc89e
    static let accentMuted = adaptive(0xe3f5ed, 0x1b3529)        // #e3f5ed / #1b3529

    // Functional states (always paired with icon/dot + words)
    static let success = Color("ds-success")                     // #0f7a53 / #83dcb0
    static let danger = Color("ds-danger")                       // #b92b27 / #f0aaa5
    static let warning = Color("ds-warning")                     // #9a5b06 / #edc686

    // Semantic tints (tuned for AA+ text legibility on paper, surface, and surfaceRaised)
    static let accentTint = adaptiveAlpha(lightHex: 0x0f7a53, lightAlpha: 0.06, darkHex: 0x77d9ad, darkAlpha: 0.14)
    static let successTint = adaptiveAlpha(lightHex: 0x0f7a53, lightAlpha: 0.06, darkHex: 0x83dcb0, darkAlpha: 0.14)
    static let warningTint = adaptiveAlpha(lightHex: 0x9a5b06, lightAlpha: 0.06, darkHex: 0xedc686, darkAlpha: 0.14)
    static let dangerTint = adaptiveAlpha(lightHex: 0xb92b27, lightAlpha: 0.09, darkHex: 0xf0aaa5, darkAlpha: 0.14)

    // Interaction state fills (no opacity flash, never underlined)
    static let hoverBg = adaptiveAlpha(lightHex: 0x111615, lightAlpha: 0.045, darkHex: 0xededed, darkAlpha: 0.06)
    static let pressBg = adaptiveAlpha(lightHex: 0x111615, lightAlpha: 0.085, darkHex: 0xededed, darkAlpha: 0.10)
    static let selectedBg = adaptiveAlpha(lightHex: 0x0f7a53, lightAlpha: 0.09, darkHex: 0xededed, darkAlpha: 0.08)

    // Overlays & subtle elevation
    static let overlayScrim = adaptiveAlpha(lightHex: 0x111615, lightAlpha: 0.36, darkHex: 0x000000, darkAlpha: 0.62)
    static let shadowColor = adaptiveAlpha(lightHex: 0x111615, lightAlpha: 0.08, darkHex: 0x000000, darkAlpha: 0.36)

    // Typography (Dynamic Type friendly — no italics, no serif, no negative tracking)
    static let display = Font.largeTitle.weight(.semibold)
    static let screenTitle = Font.title2.weight(.semibold)
    static let sectionTitle = Font.title3.weight(.semibold)
    static let cardTitle = Font.headline
    static let body = Font.body
    static let rowTitle = Font.callout.weight(.semibold)
    static let secondary = Font.subheadline
    static let meta = Font.caption.weight(.medium)
    static let micro = Font.caption2.weight(.medium)

    // Technical / code typography
    static let mono = Font.system(.footnote, design: .monospaced)
    static let monoSmall = Font.system(.caption, design: .monospaced)
    static let codeDisplay = Font.system(.title2, design: .monospaced).weight(.semibold)
}

// MARK: - Status Tone

enum StatusTone: Equatable {
    case neutral
    case accent
    case success
    case warning
    case danger

    var foreground: Color {
        switch self {
        case .neutral: Theme.muted
        case .accent: Theme.accent
        case .success: Theme.success
        case .warning: Theme.warning
        case .danger: Theme.danger
        }
    }

    var dotColor: Color {
        switch self {
        case .neutral: Theme.muted
        case .accent: Theme.accent
        case .success: Theme.accent
        case .warning: Theme.warning
        case .danger: Theme.danger
        }
    }

    var background: Color {
        switch self {
        case .neutral: Theme.sunken
        case .accent: Theme.accentTint
        case .success: Theme.successTint
        case .warning: Theme.warningTint
        case .danger: Theme.dangerTint
        }
    }

    var border: Color {
        switch self {
        case .neutral: Theme.line
        case .accent: Theme.accent.opacity(0.28)
        case .success: Theme.success.opacity(0.28)
        case .warning: Theme.warning.opacity(0.32)
        case .danger: Theme.danger.opacity(0.32)
        }
    }
}

// MARK: - Elevation & Panel Modifiers

enum ElevationLevel {
    /// Flat hairline surface (default for cards and panels).
    case flat
    /// Subtle lift for raised interactive containers.
    case raised
    /// Floating chrome (e.g., `SteerBar` composer or sticky bottom bars).
    case floating
}

struct TactilePressModifier: ViewModifier {
    let isPressed: Bool
    var scale: CGFloat = DS.pressScale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .scaleEffect(isPressed && !reduceMotion ? scale : 1)
            .animation(reduceMotion ? nil : DS.springPress, value: isPressed)
    }
}

struct TactilePressStyle: ButtonStyle {
    var pressedBackground: Color = Theme.pressBg
    var cornerRadius: CGFloat = DS.rCard
    var scale: CGFloat = DS.pressScale

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background {
                if configuration.isPressed {
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .fill(pressedBackground)
                }
            }
            .modifier(TactilePressModifier(isPressed: configuration.isPressed, scale: scale))
            .animation(DS.fast, value: configuration.isPressed)
    }
}

extension View {
    /// Applies a subtle tactile spring press scale respecting Reduced Motion.
    func tactilePress(isPressed: Bool, scale: CGFloat = DS.pressScale) -> some View {
        modifier(TactilePressModifier(isPressed: isPressed, scale: scale))
    }

    /// Applies Edith's elevation grammar (flat hairline by default; shadow only for floating layers).
    @ViewBuilder
    func cardElevation(_ level: ElevationLevel) -> some View {
        switch level {
        case .flat:
            self
        case .raised:
            self.shadow(color: Theme.shadowColor, radius: 6, x: 0, y: 2)
        case .floating:
            self.shadow(color: Theme.shadowColor, radius: 14, x: 0, y: 6)
        }
    }

    /// Flat hairline-framed panel container. Kept source-compatible with existing views.
    func panel(_ background: Color = Theme.surface, padding: CGFloat = DS.s4) -> some View {
        self.padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(background, in: RoundedRectangle(cornerRadius: DS.rPanel, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: DS.rPanel, style: .continuous)
                    .strokeBorder(Theme.line, lineWidth: DS.hairline)
            }
    }

    /// Constrains content to Edith's comfortable reading width and centers it on wide displays.
    func edithContentWidth(_ maxWidth: CGFloat = DS.maxContentWidth) -> some View {
        self.frame(maxWidth: maxWidth, alignment: .leading)
            .frame(maxWidth: .infinity)
    }
}

// MARK: - Surface & List Containers

/// Hairline-framed flat card supporting stepped surfaces, concentric radii, and optional borders.
struct SurfaceCard<Content: View>: View {
    var background: Color
    var borderColor: Color
    var borderWidth: CGFloat
    var cornerRadius: CGFloat
    var padding: CGFloat
    var elevation: ElevationLevel
    @ViewBuilder var content: () -> Content

    init(
        background: Color = Theme.surface,
        borderColor: Color = Theme.line,
        borderWidth: CGFloat = DS.hairline,
        cornerRadius: CGFloat = DS.rPanel,
        padding: CGFloat = DS.s4,
        elevation: ElevationLevel = .flat,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.background = background
        self.borderColor = borderColor
        self.borderWidth = borderWidth
        self.cornerRadius = cornerRadius
        self.padding = padding
        self.elevation = elevation
        self.content = content
    }

    var body: some View {
        content()
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(background, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(borderColor, lineWidth: borderWidth)
            }
            .cardElevation(elevation)
    }
}

/// Zero-padding clipped container for flush hairline rows separated by `InsetDivider`.
struct GroupedListCard<Content: View>: View {
    var background: Color
    var borderColor: Color
    var cornerRadius: CGFloat
    @ViewBuilder var content: () -> Content

    init(
        background: Color = Theme.surface,
        borderColor: Color = Theme.line,
        cornerRadius: CGFloat = DS.rPanel,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.background = background
        self.borderColor = borderColor
        self.cornerRadius = cornerRadius
        self.content = content
    }

    var body: some View {
        VStack(spacing: 0) {
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(background, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .strokeBorder(borderColor, lineWidth: DS.hairline)
        }
    }
}

/// Crisp hairline row divider with optional leading inset (e.g. aligned past a `BrandMark`).
struct InsetDivider: View {
    var inset: CGFloat = 0
    var color: Color = Theme.lineSoft

    init(inset: CGFloat = 0, color: Color = Theme.lineSoft) {
        self.inset = inset
        self.color = color
    }

    var body: some View {
        Rectangle()
            .fill(color)
            .frame(height: DS.dividerWidth)
            .padding(.leading, inset)
            .accessibilityHidden(true)
    }
}

/// Section header with optional count pill and trailing accessory view.
struct SectionHeader<Trailing: View>: View {
    let title: String
    var count: Int?
    var uppercase: Bool
    @ViewBuilder var trailing: () -> Trailing

    init(
        _ title: String,
        count: Int? = nil,
        uppercase: Bool = false,
        @ViewBuilder trailing: @escaping () -> Trailing
    ) {
        self.title = title
        self.count = count
        self.uppercase = uppercase
        self.trailing = trailing
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: DS.s2) {
            HStack(spacing: DS.s2) {
                Text(uppercase ? title.uppercased() : title)
                    .font(uppercase ? Theme.monoSmall.weight(.medium) : Theme.cardTitle)
                    .tracking(uppercase ? 0.6 : 0)
                    .foregroundStyle(uppercase ? Theme.muted : Theme.ink)
                    .accessibilityAddTraits(.isHeader)
                if let count {
                    Text("\(count)")
                        .font(Theme.micro.monospacedDigit())
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(Theme.sunken, in: Capsule())
                        .overlay {
                            Capsule().strokeBorder(Theme.line, lineWidth: DS.hairline)
                        }
                }
            }
            Spacer(minLength: DS.s2)
            trailing()
        }
    }
}

extension SectionHeader where Trailing == EmptyView {
    init(_ title: String, count: Int? = nil, uppercase: Bool = false) {
        self.init(title, count: count, uppercase: uppercase) { EmptyView() }
    }
}

// MARK: - Brand Marks & Icons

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
    var size: CGFloat = DS.markLG
    var fallbackGlyph: String = "terminal"

    var body: some View {
        let radius = round(size * 0.28)
        let inner = size * 0.56
        ZStack {
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .fill(Theme.surfaceRaised)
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
                .strokeBorder(Theme.line, lineWidth: DS.hairline)
        }
        .accessibilityHidden(true)
    }
}

struct Glyph: View {
    let name: String
    let size: CGFloat

    init(_ name: String, size: CGFloat = DS.iconLG) {
        self.name = name
        self.size = size
    }

    var body: some View {
        Image(name)
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

// MARK: - Status Indicators & Connection Pill

/// Compact status dot. Pulses softly only while `pulsing == true` and Reduced Motion is off.
struct StatusDot: View {
    var color: Color = Theme.accent
    var size: CGFloat = 7
    var pulsing: Bool = false

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var animatePulse = false

    var body: some View {
        ZStack {
            if pulsing && !reduceMotion {
                Circle()
                    .fill(color.opacity(0.32))
                    .frame(width: size, height: size)
                    .scaleEffect(animatePulse ? 1.95 : 1)
                    .opacity(animatePulse ? 0 : 0.75)
            }
            Circle()
                .fill(color)
                .frame(width: size, height: size)
        }
        .frame(width: size, height: size)
        .onAppear { updatePulse() }
        .onChange(of: pulsing) { updatePulse() }
        .onChange(of: reduceMotion) { updatePulse() }
        .accessibilityHidden(true)
    }

    private func updatePulse() {
        if pulsing && !reduceMotion {
            animatePulse = false
            withAnimation(DS.pulse) {
                animatePulse = true
            }
        } else {
            animatePulse = false
        }
    }
}

/// Capsule status indicator that always pairs a dot or Lucide `Glyph` with visible words.
struct StatusPill: View {
    let label: String
    var tone: StatusTone = .neutral
    var icon: String? = nil
    var dot: Bool = true
    var pulsing: Bool = false
    var compact: Bool = false

    var body: some View {
        HStack(spacing: compact ? 5 : 6) {
            if let icon {
                Glyph(icon, size: compact ? 11 : 12)
                    .foregroundStyle(tone.foreground)
            } else if dot {
                StatusDot(color: tone.dotColor, size: compact ? 6 : 7, pulsing: pulsing)
            }
            Text(label)
                .font(compact ? Theme.micro : Theme.meta)
                .lineLimit(1)
        }
        .foregroundStyle(tone.foreground)
        .padding(.horizontal, compact ? 8 : 10)
        .padding(.vertical, compact ? 3 : 5)
        .background(tone.background, in: Capsule())
        .overlay {
            Capsule()
                .strokeBorder(tone.border, lineWidth: DS.hairline)
        }
        .accessibilityElement(children: .combine)
    }
}

struct ConnectionPill: View {
    let state: EdithRelaySession.State
    let paired: Bool

    private var tone: StatusTone {
        if !paired { return .neutral }
        switch state {
        case .connected: return .success
        case .connecting, .retrying: return .accent
        case .denied: return .danger
        case .unavailable, .offline: return .neutral
        }
    }

    private var label: String {
        paired ? state.rawValue : "Not paired"
    }

    var body: some View {
        HStack(spacing: 6) {
            if paired && (state == .connecting || state == .retrying) {
                ProgressView()
                    .controlSize(.mini)
                    .tint(Theme.accent)
            } else {
                StatusDot(
                    color: tone.dotColor,
                    size: 7,
                    pulsing: paired && state == .connected
                )
            }
            Text(label)
                .font(Theme.meta)
                .lineLimit(1)
        }
        .foregroundStyle(tone.foreground)
        .padding(.horizontal, 11)
        .padding(.vertical, 6)
        .background(tone.background, in: Capsule())
        .overlay {
            Capsule()
                .strokeBorder(tone.border, lineWidth: DS.hairline)
        }
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Tactile Button Styles

struct PrimaryAction: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let pressed = configuration.isPressed && enabled
        configuration.label
            .font(.headline)
            .foregroundStyle(enabled ? Theme.accentInk : Theme.muted)
            .frame(maxWidth: .infinity, minHeight: DS.ctaHeight)
            .padding(.horizontal, DS.s4)
            .background(
                enabled ? (pressed ? Theme.accentPress : Theme.accent) : Theme.surfaceField,
                in: RoundedRectangle(cornerRadius: DS.rCTA, style: .continuous)
            )
            .overlay {
                if !enabled {
                    RoundedRectangle(cornerRadius: DS.rCTA, style: .continuous)
                        .strokeBorder(Theme.line, lineWidth: DS.hairline)
                }
            }
            .modifier(TactilePressModifier(isPressed: pressed))
            .animation(reduceMotion ? nil : DS.fast, value: pressed)
    }
}

struct SecondaryAction: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let pressed = configuration.isPressed && enabled
        configuration.label
            .font(.headline)
            .foregroundStyle(enabled ? Theme.ink : Theme.muted)
            .frame(maxWidth: .infinity, minHeight: DS.ctaHeight)
            .padding(.horizontal, DS.s4)
            .background(
                enabled ? (pressed ? Theme.pressBg : Theme.surface) : Theme.surfaceInset,
                in: RoundedRectangle(cornerRadius: DS.rCTA, style: .continuous)
            )
            .overlay {
                RoundedRectangle(cornerRadius: DS.rCTA, style: .continuous)
                    .strokeBorder(enabled ? (pressed ? Theme.hairlineStrong : Theme.inputBorder.opacity(0.65)) : Theme.line, lineWidth: DS.borderWidth)
            }
            .modifier(TactilePressModifier(isPressed: pressed))
            .animation(reduceMotion ? nil : DS.fast, value: pressed)
    }
}

struct DestructiveAction: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let pressed = configuration.isPressed && enabled
        configuration.label
            .font(.headline)
            .foregroundStyle(enabled ? Theme.danger : Theme.muted)
            .frame(maxWidth: .infinity, minHeight: DS.ctaHeight)
            .padding(.horizontal, DS.s4)
            .background(
                enabled ? (pressed ? Theme.danger.opacity(0.18) : Theme.dangerTint) : Theme.surfaceInset,
                in: RoundedRectangle(cornerRadius: DS.rCTA, style: .continuous)
            )
            .overlay {
                RoundedRectangle(cornerRadius: DS.rCTA, style: .continuous)
                    .strokeBorder(enabled ? Theme.danger.opacity(pressed ? 0.45 : 0.30) : Theme.line, lineWidth: DS.hairline)
            }
            .modifier(TactilePressModifier(isPressed: pressed))
            .animation(reduceMotion ? nil : DS.fast, value: pressed)
    }
}

/// Quiet borderless action for secondary inline links and icon buttons (minimum 44pt target).
struct QuietAction: ButtonStyle {
    var foreground: Color = Theme.accent
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let pressed = configuration.isPressed && enabled
        configuration.label
            .font(.subheadline.weight(.medium))
            .foregroundStyle(enabled ? foreground : Theme.muted)
            .padding(.horizontal, DS.s3)
            .frame(minHeight: DS.minTap)
            .background(
                pressed ? Theme.hoverBg : Color.clear,
                in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
            )
            .contentShape(Rectangle())
            .modifier(TactilePressModifier(isPressed: pressed))
            .animation(reduceMotion ? nil : DS.fast, value: pressed)
    }
}

// MARK: - Rich Text, Code & Key-Value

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
            .font(Theme.body)
            .lineSpacing(3)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
    }
}

/// Monospaced code / command block with concentric radius, optional header, wrap mode, scroll cap, and copy action.
struct CodeBlock: View {
    let text: String
    var label: String? = nil
    var copyable: Bool = false
    var maxHeight: CGFloat? = nil
    var inset: Bool = false
    var wrap: Bool = false

    @State private var copied = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let radius = inset ? DS.rControl : DS.rCard
        VStack(alignment: .leading, spacing: 0) {
            if label != nil || copyable {
                HStack(spacing: DS.s2) {
                    if let label {
                        Text(label)
                            .font(Theme.monoSmall)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: DS.s2)
                    if copyable {
                        Button(action: copy) {
                            HStack(spacing: 4) {
                                if copied {
                                    Glyph("check", size: 12)
                                        .foregroundStyle(Theme.success)
                                }
                                Text(copied ? "Copied" : "Copy")
                                    .font(Theme.micro)
                                    .foregroundStyle(copied ? Theme.success : Theme.muted)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Theme.surface, in: RoundedRectangle(cornerRadius: DS.rChip, style: .continuous))
                            .overlay {
                                RoundedRectangle(cornerRadius: DS.rChip, style: .continuous)
                                    .strokeBorder(Theme.line, lineWidth: DS.hairline)
                            }
                            .frame(minWidth: DS.minTap, minHeight: DS.minTap, alignment: .trailing)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(copied ? "Copied to clipboard" : "Copy code")
                    }
                }
                .padding(.horizontal, DS.s3)
                .padding(.vertical, copyable ? 0 : DS.s2)
                InsetDivider(color: Theme.line)
            }

            codeScrollArea
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.sunken, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .strokeBorder(inset ? Theme.lineSoft : Theme.line, lineWidth: DS.hairline)
        }
    }

    @ViewBuilder
    private var codeScrollArea: some View {
        let codeText = Text(text)
            .font(Theme.mono)
            .foregroundStyle(Theme.ink)
            .lineSpacing(3)
            .textSelection(.enabled)
            .padding(DS.s3)
            .frame(maxWidth: .infinity, alignment: .leading)

        if let maxHeight {
            ScrollView(.vertical, showsIndicators: true) {
                if wrap {
                    codeText
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    ScrollView(.horizontal, showsIndicators: true) {
                        codeText
                    }
                }
            }
            .frame(maxHeight: maxHeight)
        } else if wrap {
            codeText
                .fixedSize(horizontal: false, vertical: true)
        } else {
            ScrollView(.horizontal, showsIndicators: true) {
                codeText
            }
        }
    }

    private func copy() {
        UIPasteboard.general.string = text
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        if reduceMotion {
            copied = true
        } else {
            withAnimation(DS.springContent) { copied = true }
        }
        Task {
            try? await Task.sleep(for: .seconds(1.8))
            if reduceMotion {
                copied = false
            } else {
                withAnimation(DS.fast) { copied = false }
            }
        }
    }
}

/// Clean two-column metadata row for verification details, digests, and settings summaries.
struct KeyValueRow: View {
    let label: String
    let value: String
    var monospaced: Bool = false
    var valueColor: Color = Theme.ink

    var body: some View {
        VStack(alignment: .leading, spacing: DS.s0_5) {
            Text(label)
                .font(Theme.micro)
                .foregroundStyle(Theme.muted)
            Text(value)
                .font(monospaced ? Theme.mono : Theme.secondary)
                .foregroundStyle(valueColor)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Loading, Notice & Empty States

struct InlineLoader: View {
    let text: String
    var centered = false

    init(_ text: String, centered: Bool = false) {
        self.text = text
        self.centered = centered
    }

    var body: some View {
        HStack(spacing: DS.s2 + 2) {
            ProgressView()
                .controlSize(.small)
                .tint(Theme.accent)
            Text(text)
                .font(Theme.secondary)
                .foregroundStyle(Theme.muted)
        }
        .frame(maxWidth: centered ? .infinity : nil, alignment: centered ? .center : .leading)
        .accessibilityElement(children: .combine)
    }
}

struct Notice: View {
    let text: String
    var icon: String = "circle-alert"
    var tone: StatusTone = .warning
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil

    var body: some View {
        HStack(alignment: .top, spacing: DS.s3) {
            Glyph(icon, size: DS.iconMD)
                .foregroundStyle(tone.foreground)
                .padding(.top, 1)
            VStack(alignment: .leading, spacing: DS.s2) {
                Text(text)
                    .font(.callout)
                    .foregroundStyle(Theme.ink)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
                if let actionTitle, let action {
                    Button(action: action) {
                        Text(actionTitle)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(tone == .danger ? Theme.danger : Theme.accent)
                            .frame(minWidth: DS.minTap, minHeight: DS.minTap, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.vertical, -DS.s2)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(DS.s4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tone.background, in: RoundedRectangle(cornerRadius: DS.rCard, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DS.rCard, style: .continuous)
                .strokeBorder(tone.border, lineWidth: DS.hairline)
        }
    }
}

/// Calm hairline empty state card with icon tile, clear heading, one-line copy, and optional action.
struct EmptyStateCard: View {
    let glyph: String
    let title: String
    let message: String
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil
    var centered: Bool = false

    var body: some View {
        SurfaceCard(background: Theme.surface, borderColor: Theme.line, cornerRadius: DS.rPanel, padding: DS.s5) {
            VStack(alignment: centered ? .center : .leading, spacing: DS.s3) {
                ZStack {
                    RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                        .fill(Theme.sunken)
                        .frame(width: 40, height: 40)
                        .overlay {
                            RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                                .strokeBorder(Theme.line, lineWidth: DS.hairline)
                        }
                    Glyph(glyph, size: DS.iconMD)
                        .foregroundStyle(Theme.muted)
                }
                .accessibilityHidden(true)

                VStack(alignment: centered ? .center : .leading, spacing: DS.s1) {
                    Text(title)
                        .font(Theme.cardTitle)
                        .foregroundStyle(Theme.ink)
                    Text(message)
                        .font(Theme.secondary)
                        .foregroundStyle(Theme.muted)
                        .lineSpacing(2)
                        .multilineTextAlignment(centered ? .center : .leading)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let actionTitle, let action {
                    Button(actionTitle, action: action)
                        .buttonStyle(QuietAction())
                        .padding(.horizontal, -DS.s3)
                        .padding(.top, DS.s1)
                }
            }
            .frame(maxWidth: .infinity, alignment: centered ? .center : .leading)
        }
    }
}

// MARK: - Inputs

/// Recessed text input (`Theme.surfaceField`, `DS.rControl`, `Theme.inputBorder`
/// at rest, `Theme.accent` + `DS.focusWidth` when focused). `monospaced` is for
/// paths, commands and other literal input.
struct RecessedTextInput: View {
    let placeholder: String
    @Binding var text: String
    var focused: FocusState<Bool>.Binding
    var lineLimit: ClosedRange<Int> = 1...5
    var monospaced = false
    var invalid = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TextField(placeholder, text: $text, axis: .vertical)
            .font(monospaced ? Theme.mono : Theme.body)
            .foregroundStyle(Theme.ink)
            .lineLimit(lineLimit)
            .textInputAutocapitalization(monospaced ? .never : .sentences)
            .autocorrectionDisabled(monospaced)
            .focused(focused)
            .padding(DS.s3)
            .frame(minHeight: DS.minTap)
            .background(Theme.surfaceField, in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                    .strokeBorder(
                        invalid ? Theme.danger : (focused.wrappedValue ? Theme.accent : Theme.inputBorder),
                        lineWidth: focused.wrappedValue || invalid ? DS.focusWidth : DS.hairline
                    )
                    .allowsHitTesting(false)
            }
            .animation(reduceMotion ? nil : DS.fast, value: focused.wrappedValue)
    }
}
