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
    /// Welcome hero pill CTA corner radius (18pt continuous).
    static let rHeroCTA: CGFloat = 18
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
    static let ctaHeroHeight: CGFloat = 54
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
    /// Toggle switch thumb travel.
    static let springToggle = Animation.spring(response: 0.28, dampingFraction: 0.82)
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

    // Appearance-independent camera viewfinder chrome
    static let cameraBackdrop = Color.black
    static let cameraScrim = Color.black.opacity(0.62)
    static let cameraChromeFill = Color.black.opacity(0.48)
    static let cameraPromptFill = Color.black.opacity(0.62)
    static let cameraChromeStroke = Color.white.opacity(0.22)
    static let cameraChromePress = Color.white.opacity(0.18)
    static let cameraInk = Color.white
    static let cameraBracket = Color.white.opacity(0.95)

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
        case .success: Theme.success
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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background {
                if configuration.isPressed {
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .fill(pressedBackground)
                }
            }
            .modifier(TactilePressModifier(isPressed: configuration.isPressed, scale: scale))
            .animation(reduceMotion ? nil : DS.fast, value: configuration.isPressed)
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
        HStack(alignment: .center, spacing: DS.s2) {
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
        .frame(minHeight: 28)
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
        let systemImage: String?

        init(assetName: String, isMono: Bool, systemImage: String? = nil) {
            self.assetName = assetName
            self.isMono = isMono
            self.systemImage = systemImage
        }
    }

    private static let t3Match = Match(
        assetName: "brand-t3",
        isMono: true,
        systemImage: "rectangle.split.2x1"
    )

    private static let rules: [(tokens: [String], match: Match)] = [
        (["grok-bot", "grokbot", "grok bot"], Match(assetName: "brand-grok-bot", isMono: true)),
        (["grok"], Match(assetName: "brand-grok", isMono: true)),
        (["claude-code", "claude code", "claude-desktop", "claude desktop", "claude"], Match(assetName: "brand-claude", isMono: false)),
        (["antigravity", "agy"], Match(assetName: "brand-antigravity", isMono: false)),
        (["codex"], Match(assetName: "brand-codex", isMono: false)),
        (["cursor"], Match(assetName: "brand-cursor", isMono: true)),
        (["gemini-cli", "gemini cli", "gemini"], Match(assetName: "brand-gemini", isMono: false)),
        (["openclaw", "open-claw", "openclaw-gateway"], Match(assetName: "brand-openclaw", isMono: false)),
        (["t3-code", "t3 code"], t3Match),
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
        if normalized == "t3"
            || normalized.hasPrefix("t3 ")
            || normalized.hasPrefix("t3-")
            || normalized.hasPrefix("t3_") {
            return t3Match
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
                if let systemImage = match.systemImage, UIImage(named: match.assetName) == nil {
                    Image(systemName: systemImage)
                        .font(.system(size: size * 0.45, weight: .medium))
                        .foregroundStyle(Theme.ink)
                } else {
                    Image(match.assetName)
                        .renderingMode(match.isMono ? .template : .original)
                        .resizable()
                        .scaledToFit()
                        .foregroundStyle(Theme.ink)
                        .frame(width: inner, height: inner)
                }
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

/// Framed icon badge matching `BrandMark`'s continuous radius proportion (`round(size * 0.28)`).
struct IconTile: View {
    let glyph: String?
    let systemImage: String?
    var size: CGFloat = 32
    var tone: StatusTone = .neutral
    var iconSize: CGFloat? = nil
    var isLoading: Bool = false
    var loaderPose: EdithPixelLoader.Pose = .live

    init(
        _ glyph: String,
        size: CGFloat = 32,
        tone: StatusTone = .neutral,
        iconSize: CGFloat? = nil,
        isLoading: Bool = false,
        loaderPose: EdithPixelLoader.Pose = .live
    ) {
        self.glyph = glyph
        self.systemImage = nil
        self.size = size
        self.tone = tone
        self.iconSize = iconSize
        self.isLoading = isLoading
        self.loaderPose = loaderPose
    }

    init(systemImage: String, size: CGFloat = DS.markXL, tone: StatusTone = .neutral) {
        self.glyph = nil
        self.systemImage = systemImage
        self.size = size
        self.tone = tone
        self.iconSize = nil
        self.isLoading = false
        self.loaderPose = .live
    }

    var body: some View {
        let radius = round(size * 0.28)
        let resolvedIconSize = iconSize ?? round(size * 0.5)
        ZStack {
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .fill(isLoading || tone == .neutral ? Theme.sunken : tone.background)
            if isLoading {
                EdithPixelLoader(
                    variant: .orbit,
                    size: size >= 44 ? .lg : .md,
                    tint: Theme.accent,
                    pose: loaderPose
                )
            } else if let glyph {
                Glyph(glyph, size: resolvedIconSize)
                    .foregroundStyle(tone.foreground)
            } else if let systemImage {
                Image(systemName: systemImage)
                    .font(.title2.weight(.medium))
                    .foregroundStyle(tone.foreground)
            }
        }
        .frame(width: size, height: size)
        .overlay {
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .strokeBorder(isLoading || tone == .neutral ? Theme.line : tone.border, lineWidth: DS.hairline)
        }
        .accessibilityHidden(true)
    }
}

// MARK: - Toggle Switch

struct EdithToggleStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        Button {
            configuration.isOn.toggle()
            UISelectionFeedbackGenerator().selectionChanged()
        } label: {
            configuration.label
        }
        .buttonStyle(EdithSwitchButtonStyle(isOn: configuration.isOn))
        // .switch is required: inheriting this style would recurse.
        .accessibilityRepresentation {
            Toggle(isOn: configuration.$isOn) { configuration.label }
                .toggleStyle(.switch)
        }
    }
}

private struct EdithSwitchButtonStyle: ButtonStyle {
    let isOn: Bool

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: DS.s3) {
            configuration.label
                .frame(maxWidth: .infinity, alignment: .leading)
            EdithSwitchTrack(isOn: isOn, pressed: configuration.isPressed)
        }
        .frame(minWidth: DS.minTap, minHeight: DS.minTap)
        .contentShape(Rectangle())
    }
}

private struct EdithSwitchTrack: View {
    let isOn: Bool
    let pressed: Bool
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var track: Color {
        enabled ? (isOn ? Theme.accent : Theme.inputBorder)
                : (isOn ? Theme.accentMuted : Theme.surfaceInset)
    }

    private var stroke: Color {
        enabled ? (isOn ? .clear : Theme.pressBg) : Theme.line
    }

    private var thumb: Color {
        enabled ? (isOn ? Theme.accentInk : Theme.surface) : Theme.muted
    }

    var body: some View {
        // Alignment instead of offset, so it mirrors in right-to-left layouts.
        ZStack(alignment: isOn ? .trailing : .leading) {
            Capsule()
                .fill(track)
                .overlay {
                    Capsule().strokeBorder(stroke, lineWidth: DS.hairline)
                }
            Capsule()
                .fill(thumb)
                .frame(width: pressed && enabled && !reduceMotion ? 23 : 20, height: 20)
                .shadow(color: .black.opacity(enabled ? 0.22 : 0), radius: 1, x: 0, y: 1)
                .padding(3)
        }
        .frame(width: 44, height: 26)
        .animation(reduceMotion ? nil : DS.springToggle, value: isOn)
        .animation(reduceMotion ? nil : DS.springPress, value: pressed)
    }
}

// MARK: - Pixel Loaders

struct EdithPixelLoader: View {
    enum Variant { case dots, orbit }
    enum Size { case sm, md, lg }
    /// `.still` and `.at` exist because `accessibilityReduceMotion` is get-only in tests.
    enum Pose: Equatable { case live, still, at(Double) }

    var variant: Variant = .dots
    var size: Size = .md
    var tint: Color = Theme.accent
    var pose: Pose = .live
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var m: (dot: CGFloat, gap: CGFloat, w: CGFloat, h: CGFloat, lift: CGFloat, ring: CGFloat, sat: CGFloat) {
        switch size {
        case .sm: (3, 2, 14, 12, 1.5, 14, 3)
        case .md: (4, 3, 18, 16, 2, 18, 4)
        case .lg: (6, 4, 26, 24, 3, 32, 6)
        }
    }

    var body: some View {
        Group {
            if case .at(let t) = pose {
                mark(t)
            } else if reduceMotion || pose == .still {
                mark(nil)
            } else {
                TimelineView(.animation(minimumInterval: 1.0 / 30)) { context in
                    mark(context.date.timeIntervalSinceReferenceDate)
                }
            }
        }
        .frame(width: variant == .dots ? m.w : m.ring, height: variant == .dots ? m.h : m.ring)
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private func mark(_ t: Double?) -> some View {
        switch variant {
        case .dots:
            HStack(spacing: m.gap) {
                ForEach(0..<3, id: \.self) { i in
                    let wave = t.map { Self.wave($0, i) }
                    Circle()
                        .fill(tint)
                        .frame(width: m.dot, height: m.dot)
                        .opacity(wave.map { 0.35 + 0.65 * $0 } ?? [0.4, 0.7, 1.0][i])
                        .offset(y: -m.lift * CGFloat(wave ?? 0))
                }
            }
        case .orbit:
            ZStack {
                Circle()
                    .strokeBorder(tint.opacity(0.22), lineWidth: 1.5)
                Circle()
                    .fill(tint)
                    .frame(width: m.sat, height: m.sat)
                    .offset(y: -(m.ring - m.sat) / 2)
                    .rotationEffect(.degrees(t.map { $0.truncatingRemainder(dividingBy: 2.2) / 2.2 * 360 } ?? 45))
            }
        }
    }

    private static func wave(_ t: Double, _ index: Int) -> Double {
        var p = (t / 1.05 - Double(index) * 0.14 / 1.05).truncatingRemainder(dividingBy: 1)
        if p < 0 { p += 1 }
        return p < 0.5 ? sin(p * 2 * .pi) : 0
    }
}

/// Lays out both states at once so switching never causes a width or height jump.
struct LoadingLabel: View {
    let title: String
    let loadingTitle: String
    var glyph: String? = nil
    let isLoading: Bool
    var tint: Color = Theme.accentInk
    var loaderPose: EdithPixelLoader.Pose = .live

    var body: some View {
        ZStack {
            HStack(spacing: DS.s2) {
                if let glyph { Glyph(glyph, size: DS.iconMD) }
                Text(title)
            }
            .opacity(isLoading ? 0 : 1)
            .accessibilityHidden(isLoading)

            HStack(spacing: DS.s2) {
                EdithPixelLoader(tint: tint, pose: isLoading ? loaderPose : .still)
                Text(loadingTitle)
            }
            .opacity(isLoading ? 1 : 0)
            .accessibilityHidden(!isLoading)
        }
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

/// Capsule status indicator that always pairs a dot, loader, or Lucide `Glyph` with visible words.
struct StatusPill: View {
    let label: String
    var tone: StatusTone = .neutral
    var icon: String? = nil
    var dot: Bool = true
    var pulsing: Bool = false
    var loading: Bool = false
    var compact: Bool = false
    var leadingSlotWidth: CGFloat? = nil

    var body: some View {
        HStack(spacing: compact ? 5 : 6) {
            if loading || icon != nil || dot {
                leadingIndicator
                    .frame(width: leadingSlotWidth, alignment: .center)
            }
            Text(label)
                .font(compact ? Theme.micro : Theme.meta)
                .lineLimit(1)
        }
        .foregroundStyle(tone.foreground)
        .padding(.horizontal, compact ? 8 : 10)
        .padding(.vertical, compact ? 3 : 5)
        .background {
            // Opaque backing keeps pill label contrast >= 4.5:1 even inside pressed rows.
            Capsule().fill(Theme.surface)
            Capsule().fill(tone.background)
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var leadingIndicator: some View {
        if loading {
            EdithPixelLoader(variant: .dots, size: .sm, tint: tone.foreground)
        } else if let icon {
            Glyph(icon, size: compact ? 11 : 12)
                .foregroundStyle(tone.foreground)
        } else if dot {
            StatusDot(color: tone.dotColor, size: compact ? 6 : 7, pulsing: pulsing)
        }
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
        guard paired else { return "Not connected" }
        switch state {
        case .unavailable: return "Offline"
        default: return state.rawValue
        }
    }

    private var isConnecting: Bool {
        paired && (state == .connecting || state == .retrying)
    }

    var body: some View {
        StatusPill(
            label: label,
            tone: tone,
            dot: true,
            pulsing: paired && state == .connected,
            loading: isConnecting,
            compact: false,
            leadingSlotWidth: 14
        )
    }
}

// MARK: - Tactile Button Styles

struct PrimaryAction: ButtonStyle {
    var isLoading: Bool = false
    var height: CGFloat = DS.ctaHeight
    var cornerRadius: CGFloat = DS.rCTA
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let active = enabled || isLoading
        let pressed = configuration.isPressed && enabled
        configuration.label
            .font(.headline)
            .foregroundStyle(active ? Theme.accentInk : Theme.muted)
            .frame(maxWidth: .infinity, minHeight: height)
            .padding(.horizontal, DS.s4)
            .background(
                active ? (pressed ? Theme.accentPress : Theme.accent) : Theme.surfaceField,
                in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
            )
            .overlay {
                if !active {
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .strokeBorder(Theme.line, lineWidth: DS.hairline)
                }
            }
            .modifier(TactilePressModifier(isPressed: pressed))
            .animation(reduceMotion ? nil : DS.fast, value: pressed)
    }
}

struct SecondaryAction: ButtonStyle {
    var isLoading: Bool = false
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let active = enabled || isLoading
        let pressed = configuration.isPressed && enabled
        configuration.label
            .font(.headline)
            .foregroundStyle(active ? Theme.ink : Theme.muted)
            .frame(maxWidth: .infinity, minHeight: DS.ctaHeight)
            .padding(.horizontal, DS.s4)
            .background(
                active ? (pressed ? Theme.pressBg : Theme.surface) : Theme.surfaceInset,
                in: RoundedRectangle(cornerRadius: DS.rCTA, style: .continuous)
            )
            .overlay {
                RoundedRectangle(cornerRadius: DS.rCTA, style: .continuous)
                    .strokeBorder(
                        active ? (pressed ? Theme.hairlineStrong : Theme.inputBorder.opacity(0.65)) : Theme.line,
                        lineWidth: DS.borderWidth
                    )
            }
            .modifier(TactilePressModifier(isPressed: pressed))
            .animation(reduceMotion ? nil : DS.fast, value: pressed)
    }
}

struct DestructiveAction: ButtonStyle {
    var isLoading: Bool = false
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let active = enabled || isLoading
        let pressed = configuration.isPressed && enabled
        configuration.label
            .font(.headline)
            .foregroundStyle(active ? Theme.danger : Theme.muted)
            .frame(maxWidth: .infinity, minHeight: DS.ctaHeight)
            .padding(.horizontal, DS.s4)
            .background(
                active ? (pressed ? Theme.danger.opacity(0.18) : Theme.dangerTint) : Theme.surfaceInset,
                in: RoundedRectangle(cornerRadius: DS.rCTA, style: .continuous)
            )
            .overlay {
                RoundedRectangle(cornerRadius: DS.rCTA, style: .continuous)
                    .strokeBorder(active ? Theme.danger.opacity(pressed ? 0.45 : 0.30) : Theme.line, lineWidth: DS.hairline)
            }
            .modifier(TactilePressModifier(isPressed: pressed))
            .animation(reduceMotion ? nil : DS.fast, value: pressed)
    }
}

/// Quiet borderless action for secondary inline links and icon buttons (minimum 44×44pt target).
struct QuietAction: ButtonStyle {
    var foreground: Color = Theme.accent
    var pressedForeground: Color? = nil
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let pressed = configuration.isPressed && enabled
        let activeColor = pressed ? (pressedForeground ?? (foreground == Theme.accent ? Theme.accentPress : foreground)) : foreground
        configuration.label
            .font(.subheadline.weight(.medium))
            .foregroundStyle(enabled ? activeColor : Theme.muted)
            .padding(.horizontal, DS.s3)
            .frame(minWidth: DS.minTap, minHeight: DS.minTap)
            .background(
                pressed ? Theme.pressBg : Color.clear,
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

    var body: some View {
        RichFormattedInline(text)
    }
}

/// Shared copy chip with 44pt hit area and `.task(id:)` timer reset on rapid taps.
struct CopyChip: View {
    private let textProvider: () -> String
    var title: String = "Copy"
    var glyph: String? = nil
    var alignment: Alignment = .trailing
    var accessibilityLabel: String? = nil
    var quiet: Bool = false

    @State private var copied = false
    @State private var copyCount = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(text: String, title: String = "Copy", glyph: String? = nil, alignment: Alignment = .trailing, accessibilityLabel: String? = nil, quiet: Bool = false) {
        self.textProvider = { text }
        self.title = title
        self.glyph = glyph
        self.alignment = alignment
        self.accessibilityLabel = accessibilityLabel
        self.quiet = quiet
    }

    init(textProvider: @escaping () -> String, title: String = "Copy", glyph: String? = nil, alignment: Alignment = .trailing, accessibilityLabel: String? = nil, quiet: Bool = false) {
        self.textProvider = textProvider
        self.title = title
        self.glyph = glyph
        self.alignment = alignment
        self.accessibilityLabel = accessibilityLabel
        self.quiet = quiet
    }

    var body: some View {
        Button(action: copy) {
            HStack(spacing: 4) {
                if copied {
                    Glyph("check", size: 12)
                        .foregroundStyle(Theme.success)
                } else if let glyph {
                    Glyph(glyph, size: 12)
                        .foregroundStyle(Theme.muted)
                }
                Text(copied ? "Copied" : title)
                    .font(Theme.micro)
                    .foregroundStyle(copied ? Theme.success : Theme.muted)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                quiet ? (copied ? Theme.successTint : Color.clear) : Theme.surface,
                in: RoundedRectangle(cornerRadius: DS.rChip, style: .continuous)
            )
            .overlay {
                if !quiet {
                    RoundedRectangle(cornerRadius: DS.rChip, style: .continuous)
                        .strokeBorder(Theme.line, lineWidth: DS.hairline)
                }
            }
            .frame(minWidth: DS.minTap, minHeight: DS.minTap, alignment: alignment)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copied ? "Copied to clipboard" : (accessibilityLabel ?? title))
        .task(id: copyCount) {
            guard copyCount > 0 else { return }
            try? await Task.sleep(for: .seconds(1.8))
            guard !Task.isCancelled else { return }
            if reduceMotion {
                copied = false
            } else {
                withAnimation(DS.fast) { copied = false }
            }
        }
    }

    private func copy() {
        UIPasteboard.general.string = textProvider()
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        if reduceMotion {
            copied = true
        } else {
            withAnimation(DS.springContent) { copied = true }
        }
        copyCount += 1
    }
}

/// Monospaced code / command block with concentric radius, optional header, wrap mode, scroll cap, and copy action.
struct CodeBlock: View {
    let text: String
    var label: String? = nil
    var copyable: Bool = false
    var copyText: String? = nil
    var copyTitle: String = "Copy"
    var copyAccessibilityLabel: String? = nil
    var maxHeight: CGFloat? = nil
    var inset: Bool = false
    var wrap: Bool = false

    private var resolvedCopyText: String? {
        if let copyText { return copyText }
        return copyable ? text : nil
    }

    var body: some View {
        let radius = inset ? DS.rControl : DS.rCard
        VStack(alignment: .leading, spacing: 0) {
            if label != nil || resolvedCopyText != nil {
                HStack(spacing: DS.s2) {
                    if let label {
                        HStack(spacing: 5) {
                            Glyph("terminal", size: 12)
                                .foregroundStyle(Theme.muted)
                            Text(label)
                                .font(Theme.monoSmall)
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: DS.s2)
                    if let payload = resolvedCopyText {
                        CopyChip(
                            text: payload,
                            title: copyTitle,
                            glyph: "copy",
                            accessibilityLabel: copyAccessibilityLabel ?? "Copy \(label ?? "code")",
                            quiet: true
                        )
                    }
                }
                .padding(.horizontal, DS.s3)
                .padding(.vertical, resolvedCopyText != nil ? 0 : DS.s2)
                InsetDivider(color: Theme.lineSoft)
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
        let lines = text.components(separatedBy: "\n")
        let showGutter = !wrap && lines.count >= 2
        let codeContent: AnyView = showGutter
            ? AnyView(
                HStack(alignment: .top, spacing: DS.s3) {
                    Text(lines.indices.map { "\($0 + 1)" }.joined(separator: "\n"))
                        .font(Theme.mono.monospacedDigit())
                        .foregroundStyle(Theme.muted.opacity(0.65))
                        .lineSpacing(3)
                        .multilineTextAlignment(.trailing)
                        .fixedSize(horizontal: true, vertical: true)
                        .accessibilityHidden(true)
                    Text(text)
                        .font(Theme.mono)
                        .foregroundStyle(Theme.ink)
                        .lineSpacing(3)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(DS.s3)
            )
            : AnyView(
                Text(text)
                    .font(Theme.mono)
                    .foregroundStyle(Theme.ink)
                    .lineSpacing(3)
                    .textSelection(.enabled)
                    .padding(DS.s3)
                    .frame(maxWidth: .infinity, alignment: .leading)
            )

        if let maxHeight {
            ScrollView(.vertical, showsIndicators: true) {
                if wrap {
                    codeContent
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    ScrollView(.horizontal, showsIndicators: true) {
                        codeContent
                    }
                }
            }
            .frame(maxHeight: maxHeight)
        } else if wrap {
            codeContent
                .fixedSize(horizontal: false, vertical: true)
        } else {
            ScrollView(.horizontal, showsIndicators: true) {
                codeContent
            }
        }
    }
}

/// Clean metadata row for verification details, digests, and settings summaries.
struct KeyValueRow: View {
    enum Axis { case vertical, horizontal }

    let label: String
    let value: String
    var monospaced: Bool = false
    var valueColor: Color = Theme.ink
    var axis: Axis = .vertical

    var body: some View {
        Group {
            switch axis {
            case .vertical:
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
            case .horizontal:
                HStack(alignment: .firstTextBaseline, spacing: DS.s3) {
                    Text(label)
                        .font(Theme.meta)
                        .foregroundStyle(Theme.muted)
                    Spacer(minLength: DS.s2)
                    Text(value)
                        .font(monospaced ? Theme.mono : Theme.secondary.weight(.medium))
                        .foregroundStyle(valueColor)
                        .multilineTextAlignment(.trailing)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Loading, Notice & Empty States

/// Source-compatible with `InlineLoader(_:centered:)`.
struct InlineLoader: View {
    let text: String
    var centered = false
    var variant: EdithPixelLoader.Variant = .dots
    var size: EdithPixelLoader.Size = .md
    var tint: Color = Theme.accent
    var font: Font = Theme.secondary
    var pose: EdithPixelLoader.Pose = .live

    init(
        _ text: String,
        centered: Bool = false,
        variant: EdithPixelLoader.Variant = .dots,
        size: EdithPixelLoader.Size = .md,
        tint: Color = Theme.accent,
        font: Font = Theme.secondary,
        pose: EdithPixelLoader.Pose = .live
    ) {
        self.text = text
        self.centered = centered
        self.variant = variant
        self.size = size
        self.tint = tint
        self.font = font
        self.pose = pose
    }

    var body: some View {
        HStack(spacing: DS.s2) {
            EdithPixelLoader(variant: variant, size: size, tint: tint, pose: pose)
            Text(text)
                .font(font)
                .foregroundStyle(Theme.muted)
        }
        .frame(minHeight: 20)
        .frame(maxWidth: centered ? .infinity : nil, alignment: centered ? .center : .leading)
        .accessibilityElement(children: .combine)
    }
}

/// Renders metadata segments across lines without ever producing leading or
/// trailing orphan `·` separators on line wrap.
struct MetadataFlow: View {
    let segments: [String]
    var font: Font = Theme.meta
    var color: Color = Theme.muted
    var dotSpacing: CGFloat = 5
    var lineSpacing: CGFloat = 2

    private var cleanSegments: [String] {
        segments
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    var body: some View {
        let items = cleanSegments
        if !items.isEmpty {
            Group {
                if items.count == 1 {
                    Text(items[0])
                        .font(font)
                        .foregroundStyle(color)
                        .lineLimit(1)
                } else {
                    ViewThatFits(in: .horizontal) {
                        joinedLine(items, fixed: true)
                        if items.count >= 3 {
                            VStack(alignment: .leading, spacing: lineSpacing) {
                                joinedLine(Array(items.prefix(2)), fixed: true)
                                joinedLine(Array(items.dropFirst(2)), fixed: true)
                            }
                        }
                        if items.count >= 4 {
                            VStack(alignment: .leading, spacing: lineSpacing) {
                                joinedLine(Array(items.prefix(2)), fixed: true)
                                Text(items[2]).font(font).foregroundStyle(color).lineLimit(1)
                                joinedLine(Array(items.dropFirst(3)), fixed: true)
                            }
                        }
                        VStack(alignment: .leading, spacing: lineSpacing) {
                            ForEach(Array(items.enumerated()), id: \.offset) { _, segment in
                                Text(segment)
                                    .font(font)
                                    .foregroundStyle(color)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(items.joined(separator: ", "))
        }
    }

    private func joinedLine(_ items: [String], fixed: Bool) -> some View {
        HStack(spacing: dotSpacing) {
            ForEach(Array(items.enumerated()), id: \.offset) { index, segment in
                if index > 0 {
                    Text("·")
                        .font(font)
                        .foregroundStyle(color.opacity(0.75))
                        .fixedSize()
                }
                Text(segment)
                    .font(font)
                    .foregroundStyle(color)
                    .lineLimit(1)
                    .fixedSize(horizontal: fixed, vertical: false)
            }
        }
    }
}

struct Notice: View {
    let text: String
    var icon: String = "circle-alert"
    var tone: StatusTone = .warning
    var actionTitle: String? = nil
    var isActionLoading: Bool = false
    var loadingActionTitle: String = "Retrying…"
    var action: (() -> Void)? = nil

    var body: some View {
        Group {
            if let actionTitle, let action {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .center, spacing: DS.s3) {
                        Glyph(icon, size: DS.iconMD)
                            .foregroundStyle(tone.foreground)
                        Text(text)
                            .font(Theme.secondary)
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                        Spacer(minLength: DS.s2)
                        noticeAction(title: actionTitle, alignment: .trailing, action: action)
                    }
                    HStack(alignment: .top, spacing: DS.s3) {
                        Glyph(icon, size: DS.iconMD)
                            .foregroundStyle(tone.foreground)
                            .padding(.top, 2)
                        VStack(alignment: .leading, spacing: DS.s1) {
                            noticeText
                            noticeAction(title: actionTitle, alignment: .leading, action: action)
                                .padding(.vertical, -DS.s1)
                        }
                        Spacer(minLength: 0)
                    }
                }
            } else {
                HStack(alignment: .top, spacing: DS.s3) {
                    Glyph(icon, size: DS.iconMD)
                        .foregroundStyle(tone.foreground)
                        .padding(.top, 2)
                    noticeText
                    Spacer(minLength: 0)
                }
            }
        }
        .padding(.horizontal, DS.s4)
        .padding(.vertical, DS.s3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tone.background, in: RoundedRectangle(cornerRadius: DS.rCard, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DS.rCard, style: .continuous)
                .strokeBorder(tone.border, lineWidth: DS.hairline)
        }
    }

    private var noticeText: some View {
        Text(text)
            .font(Theme.secondary)
            .foregroundStyle(Theme.ink)
            .lineSpacing(2)
            .fixedSize(horizontal: false, vertical: true)
    }

    private var actionColor: Color {
        switch tone {
        case .danger: Theme.danger
        case .warning: Theme.warning
        default: Theme.accent
        }
    }

    private func noticeAction(title: String, alignment: Alignment, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: DS.s1) {
                if isActionLoading {
                    EdithPixelLoader(variant: .dots, size: .sm, tint: actionColor)
                    Text(loadingActionTitle)
                } else {
                    Text(title)
                }
            }
            .font(Theme.secondary.weight(.semibold))
            .foregroundStyle(actionColor)
            .fixedSize()
            .frame(minWidth: DS.minTap, minHeight: DS.minTap, alignment: alignment)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isActionLoading)
    }
}

/// Calm hairline empty state card with icon tile (or orbit loader), heading, copy, and optional action.
struct EmptyStateCard: View {
    let glyph: String
    let title: String
    let message: String
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil
    var centered: Bool = false
    var isLoading: Bool = false

    var body: some View {
        SurfaceCard(background: Theme.surface, borderColor: Theme.line, cornerRadius: DS.rPanel, padding: DS.s5) {
            VStack(alignment: centered ? .center : .leading, spacing: DS.s3) {
                IconTile(glyph, size: isLoading ? 44 : 40, tone: .neutral, isLoading: isLoading)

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

// MARK: - Segmented Control

struct EdithSegmentedOption<Selection: Hashable>: Identifiable {
    let value: Selection
    let label: String
    var id: Selection { value }
}

/// 44pt segmented control matching Edith's sunken-track + surface-thumb elevation grammar.
struct EdithSegmented<Selection: Hashable>: View {
    @Binding var selection: Selection
    let options: [EdithSegmentedOption<Selection>]

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var thumbNamespace

    var body: some View {
        HStack(spacing: 0) {
            ForEach(options) { option in
                let selected = option.value == selection
                Button {
                    guard selection != option.value else { return }
                    UISelectionFeedbackGenerator().selectionChanged()
                    selection = option.value
                } label: {
                    Text(option.label)
                        .font(Theme.secondary.weight(selected ? .semibold : .medium))
                        .foregroundStyle(selected ? Theme.ink : Theme.muted)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                        .padding(.horizontal, DS.s2)
                        .frame(maxWidth: .infinity, minHeight: DS.minTap - 6)
                        .background {
                            if selected {
                                RoundedRectangle(cornerRadius: DS.rControl - 2, style: .continuous)
                                    .fill(Theme.surface)
                                    .overlay {
                                        RoundedRectangle(cornerRadius: DS.rControl - 2, style: .continuous)
                                            .strokeBorder(Theme.line, lineWidth: DS.hairline)
                                    }
                                    .matchedGeometryEffect(id: "edith-segmented-thumb", in: thumbNamespace)
                            }
                        }
                        .padding(3)
                        .frame(maxWidth: .infinity, minHeight: DS.minTap)
                        .contentShape(Rectangle())
                        .animation(reduceMotion ? nil : DS.springContent, value: selection)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected ? [.isSelected] : [])
            }
        }
        .frame(minHeight: DS.minTap)
        .background(Theme.sunken, in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                .strokeBorder(Theme.line, lineWidth: DS.hairline)
        }
    }
}

// MARK: - Inputs

private struct RecessedFieldModifier: ViewModifier {
    let focused: Bool
    let invalid: Bool
    let leadingPadding: CGFloat
    let trailingPadding: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .padding(.leading, leadingPadding)
            .padding(.trailing, trailingPadding)
            .frame(minHeight: DS.minTap + 4)
            .background(
                focused ? Theme.surface : Theme.surfaceField,
                in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
            )
            .overlay {
                RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                    .strokeBorder(
                        invalid ? Theme.danger : (focused ? Theme.accent : Theme.inputBorder),
                        lineWidth: focused || invalid ? DS.focusWidth : DS.hairline
                    )
                    .allowsHitTesting(false)
            }
            .contentShape(Rectangle())
            .animation(reduceMotion ? nil : DS.fast, value: focused)
    }
}

extension View {
    func recessedField(
        focused: Bool,
        invalid: Bool = false,
        leadingPadding: CGFloat = DS.s3,
        trailingPadding: CGFloat = DS.s3
    ) -> some View {
        modifier(RecessedFieldModifier(
            focused: focused,
            invalid: invalid,
            leadingPadding: leadingPadding,
            trailingPadding: trailingPadding
        ))
    }
}

/// Recessed multi-line text input (`Theme.surfaceField`, `DS.rControl`, `Theme.inputBorder`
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
            .contentShape(Rectangle())
            .onTapGesture {
                focused.wrappedValue = true
            }
            .animation(reduceMotion ? nil : DS.fast, value: focused.wrappedValue)
    }
}

/// Shared 4-digit verification code input with large cells and optional blinking caret.
struct FourDigitCodeField: View {
    @Binding var code: String
    @FocusState.Binding var isFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var cursorVisible = true

    var body: some View {
        ZStack {
            HStack(spacing: DS.s3) {
                ForEach(0..<4, id: \.self) { index in
                    let digit = digitAt(index)
                    let isActive = isFocused && (index == code.count || (index == 3 && code.count == 4))
                    let hasDigit = digit != nil

                    Text(digit ?? " ")
                        .font(Theme.codeDisplay.monospacedDigit())
                        .foregroundStyle(Theme.ink)
                        .opacity(hasDigit ? 1 : 0)
                        .transition(reduceMotion ? .identity : .scale(scale: 0.85).combined(with: .opacity))
                        .padding(.vertical, DS.s2)
                        .frame(maxWidth: .infinity, minHeight: 64)
                        .background(
                            isActive ? Theme.surface : Theme.surfaceField,
                            in: RoundedRectangle(cornerRadius: DS.rCard, style: .continuous)
                        )
                        .overlay {
                            RoundedRectangle(cornerRadius: DS.rCard, style: .continuous)
                                .strokeBorder(
                                    isActive
                                        ? Theme.accent
                                        : (hasDigit ? Theme.hairlineStrong : Theme.inputBorder),
                                    lineWidth: isActive ? DS.focusWidth : DS.hairline
                                )
                        }
                        .overlay {
                            if !hasDigit && isActive {
                                RoundedRectangle(cornerRadius: 1, style: .continuous)
                                    .fill(Theme.accent)
                                    .frame(width: 18, height: 2.5)
                                    .offset(y: 12)
                                    .opacity(reduceMotion ? 1 : (cursorVisible ? 1 : 0.25))
                            }
                        }
                        .animation(reduceMotion ? nil : DS.fast, value: isActive)
                        .animation(reduceMotion ? nil : DS.springPress, value: digit)
                }
            }
            .accessibilityHidden(true)
            TextField("", text: $code)
                .keyboardType(.numberPad)
                .textContentType(.oneTimeCode)
                .focused($isFocused)
                .tint(.clear)
                .foregroundStyle(.clear)
                .frame(maxWidth: .infinity, minHeight: 64)
                .contentShape(Rectangle())
                .accessibilityLabel("4-digit verification code")
                .accessibilityValue(code.isEmpty ? "Empty" : code)
        }
        .contentShape(Rectangle())
        .onTapGesture {
            isFocused = true
        }
        .onAppear { updateCursorBlink() }
        .onChange(of: isFocused) { updateCursorBlink() }
        .onChange(of: reduceMotion) { updateCursorBlink() }
    }

    private func digitAt(_ index: Int) -> String? {
        guard index < code.count else { return nil }
        let charIndex = code.index(code.startIndex, offsetBy: index)
        return String(code[charIndex])
    }

    private func updateCursorBlink() {
        if isFocused && !reduceMotion {
            cursorVisible = true
            withAnimation(.easeInOut(duration: 0.7).repeatForever(autoreverses: true)) {
                cursorVisible = false
            }
        } else {
            cursorVisible = true
        }
    }
}

// MARK: - Plain-English Error Formatting

/// Rewrites standalone transport terms (`gateway`, `relay`) in view-layer error notices
/// into calm plain English without altering hostnames, URLs, or underlying protocol helpers.
func friendlyUserError(_ error: Error) -> String {
    friendlyUserCopy(gatewayProblem(error))
}

func friendlyUserCopy(_ raw: String) -> String {
    let replacements: [(pattern: String, template: String)] = [
        (#"(?<![A-Za-z0-9_.-])The gateway(?![A-Za-z0-9_.-])"#, "Edith"),
        (#"(?<![A-Za-z0-9_.-])the gateway(?![A-Za-z0-9_.-])"#, "Edith"),
        (#"(?<![A-Za-z0-9_.-])Gateway(?![A-Za-z0-9_.-])"#, "Server"),
        (#"(?<![A-Za-z0-9_.-])gateway(?![A-Za-z0-9_.-])"#, "server"),
        (#"(?<![A-Za-z0-9_.-])The relay(?![A-Za-z0-9_.-])"#, "The connection"),
        (#"(?<![A-Za-z0-9_.-])the relay(?![A-Za-z0-9_.-])"#, "the connection"),
        (#"(?<![A-Za-z0-9_.-])Relay(?![A-Za-z0-9_.-])"#, "Connection"),
        (#"(?<![A-Za-z0-9_.-])relay(?![A-Za-z0-9_.-])"#, "connection"),
    ]
    var text = raw
    for entry in replacements {
        text = text.replacingOccurrences(
            of: entry.pattern,
            with: entry.template,
            options: .regularExpression
        )
    }
    return text
}

// MARK: - LiveSession Presentation Helpers

extension LiveSession {
    var statusTone: StatusTone {
        if !gates.filter({ !$0.submitted && $0.expiresAt > .now }).isEmpty ||
            statusText.localizedCaseInsensitiveContains("wait") ||
            statusText.localizedCaseInsensitiveContains("needs") {
            return .warning
        }
        if status == "Error" || statusText.localizedCaseInsensitiveContains("error") {
            return .danger
        }
        if statusText == "Running" {
            return .accent
        }
        return .neutral
    }
}
