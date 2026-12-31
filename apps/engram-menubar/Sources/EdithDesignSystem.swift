import AppKit
import SwiftUI

// MARK: - Deterministic Render Context

struct EdithRenderContext: Equatable {
    var now: Date?
    var frozen: Bool
    var appearance: ColorScheme?
    var opaqueMaterials: Bool

    static let live = Self(
        now: nil,
        frozen: false,
        appearance: nil,
        opaqueMaterials: false
    )

    var currentDate: Date {
        now ?? Date()
    }
}

private struct EdithRenderContextKey: EnvironmentKey {
    static let defaultValue = EdithRenderContext.live
}

extension EnvironmentValues {
    var edithRenderContext: EdithRenderContext {
        get { self[EdithRenderContextKey.self] }
        set { self[EdithRenderContextKey.self] = newValue }
    }
}

// MARK: - Brand Palette (Exact Web sRGB Parity)

enum EdithBrand {
    struct PaletteHex {
        let light: UInt32
        let dark: UInt32
        let lightAlpha: CGFloat
        let darkAlpha: CGFloat
    }

    static func srgb(_ hex: UInt32, alpha: CGFloat = 1) -> NSColor {
        NSColor(
            srgbRed: CGFloat((hex >> 16) & 255) / 255,
            green: CGFloat((hex >> 8) & 255) / 255,
            blue: CGFloat(hex & 255) / 255,
            alpha: alpha
        )
    }

    static func adaptiveNSColor(
        _ light: UInt32,
        _ dark: UInt32,
        lightAlpha: CGFloat = 1,
        darkAlpha: CGFloat = 1
    ) -> NSColor {
        let lightColor = srgb(light, alpha: lightAlpha)
        let darkColor = srgb(dark, alpha: darkAlpha)
        return NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? darkColor : lightColor
        }
    }

    private static func adaptive(
        _ light: UInt32,
        _ dark: UInt32,
        lightAlpha: CGFloat = 1,
        darkAlpha: CGFloat = 1
    ) -> Color {
        Color(nsColor: adaptiveNSColor(light, dark, lightAlpha: lightAlpha, darkAlpha: darkAlpha))
    }

    static let canvasHex = PaletteHex(light: 0xFAFBFA, dark: 0x111313, lightAlpha: 1, darkAlpha: 1)
    static let surfaceHex = PaletteHex(light: 0xFFFFFF, dark: 0x181B1A, lightAlpha: 1, darkAlpha: 1)
    static let raisedHex = PaletteHex(light: 0xF3F5F4, dark: 0x151918, lightAlpha: 1, darkAlpha: 1)
    static let sunkenHex = PaletteHex(light: 0xEEF1EF, dark: 0x0C0E0D, lightAlpha: 1, darkAlpha: 1)
    static let inkHex = PaletteHex(light: 0x111615, dark: 0xEDEDED, lightAlpha: 1, darkAlpha: 1)
    static let mutedHex = PaletteHex(light: 0x525E5A, dark: 0xA1AAA6, lightAlpha: 1, darkAlpha: 1)
    static let accentHex = PaletteHex(light: 0x0F7A53, dark: 0x77D9AD, lightAlpha: 1, darkAlpha: 1)
    static let accentTextHex = PaletteHex(light: 0x0C6B48, dark: 0x77D9AD, lightAlpha: 1, darkAlpha: 1)
    static let accentTintHex = PaletteHex(light: 0xE9F3F0, dark: 0x77D9AD, lightAlpha: 1, darkAlpha: 0.14)
    static let accentInkHex = PaletteHex(light: 0xFFFFFF, dark: 0x10261B, lightAlpha: 1, darkAlpha: 1)
    static let hairlineHex = PaletteHex(light: 0xE3E8E5, dark: 0x222826, lightAlpha: 1, darkAlpha: 1)
    static let dangerHex = PaletteHex(light: 0xB92B27, dark: 0xF0AAA5, lightAlpha: 1, darkAlpha: 1)

    static let canvas = adaptive(0xFAFBFA, 0x111313)
    static let surface = adaptive(0xFFFFFF, 0x181B1A)
    static let raised = adaptive(0xF3F5F4, 0x151918)
    static let sunken = adaptive(0xEEF1EF, 0x0C0E0D)
    static let inset = adaptive(0xF4F6F5, 0x131615)
    static let field = adaptive(0xF1F4F2, 0x1E2220)
    static let hoverSurface = adaptive(0xE6EBE8, 0x242927)

    static let ink = adaptive(0x111615, 0xEDEDED)
    static let muted = adaptive(0x525E5A, 0xA1AAA6)
    static let tertiary = adaptive(0x5B6762, 0x89948F)

    static let accent = adaptive(0x0F7A53, 0x77D9AD)
    static let accentText = adaptive(0x0C6B48, 0x77D9AD)
    static let accentInk = adaptive(0xFFFFFF, 0x10261B)
    static let accentPress = adaptive(0x085036, 0x6BC89E)

    static let inputBorder = adaptive(0x899690, 0x65716B)
    static let hairline = adaptive(0xE3E8E5, 0x222826)
    static let hairlineStrong = adaptive(0xCDD5D1, 0x343C39)
    static let hoverBorder = adaptive(0x5F6C66, 0x85918B)

    static let success = adaptive(0x0C6B48, 0x83DCB0)
    static let warning = adaptive(0x9A5B06, 0xEDC686)
    static let danger = adaptive(0xB92B27, 0xF0AAA5)

    static let hover = adaptive(0x111615, 0xEDEDED, lightAlpha: 0.045, darkAlpha: 0.06)
    static let press = adaptive(0x111615, 0xEDEDED, lightAlpha: 0.085, darkAlpha: 0.10)
    static let selected = adaptive(0x0F7A53, 0xEDEDED, lightAlpha: 0.09, darkAlpha: 0.08)
    static let accentTint = adaptive(0xE9F3F0, 0x77D9AD, lightAlpha: 1, darkAlpha: 0.14)
    static let dangerHover = adaptive(0xB92B27, 0xF0AAA5, lightAlpha: 0.08, darkAlpha: 0.10)
    static let warningTint = adaptive(0x9A5B06, 0xEDC686, lightAlpha: 0.10, darkAlpha: 0.13)
    static let dangerTint = adaptive(0xB92B27, 0xF0AAA5, lightAlpha: 0.09, darkAlpha: 0.13)
    static let brandPlate = adaptive(0x0F7A53, 0x163628)
    static let brandPlateBorder = adaptive(0x0B6343, 0x285642)
    static let brandPlateInk = adaptive(0xFFFFFF, 0xEEF5F1)
}

typealias Brand = EdithBrand

// MARK: - Design Tokens

enum EdithTokens {
    enum Radius {
        static let panel: CGFloat = 12
        static let card: CGFloat = 12
        static let control: CGFloat = 9
        static let chip: CGFloat = 6
    }

    enum Space {
        static let xxs: CGFloat = 2
        static let xs: CGFloat = 4
        static let sm: CGFloat = 8
        static let md: CGFloat = 12
        static let lg: CGFloat = 16
        static let xl: CGFloat = 20
        static let xxl: CGFloat = 24
    }

    enum Size {
        static let popover: CGFloat = 392
        static let hud: CGFloat = 432
        static let hudCard: CGFloat = 384
        static let control: CGFloat = 32
        static let compactControl: CGFloat = 28
        static let mark: CGFloat = 28
        static let icon: CGFloat = 14
        static let loader: CGFloat = 16
    }

    enum Typography {
        static let title = Font.system(size: 14, weight: .semibold)
        static let section = Font.system(size: 12, weight: .semibold)
        static let body = Font.system(size: 12, weight: .regular)
        static let bodyMedium = Font.system(size: 12, weight: .medium)
        static let action = Font.system(size: 12, weight: .medium)
        static let actionStrong = Font.system(size: 12, weight: .semibold)
        static let compact = Font.system(size: 11, weight: .medium)
        static let metadata = Font.system(size: 11, weight: .regular)
        static let count = Font.system(size: 11, weight: .medium).monospacedDigit()
        static let code = Font.system(size: 11, weight: .regular, design: .monospaced)
        static let codeMedium = Font.system(size: 11, weight: .medium, design: .monospaced)
    }

    enum Motion {
        static let press = Animation.easeOut(duration: 0.12)
        static let transition = Animation.easeOut(duration: 0.18)
        static let toggle = Animation.spring(response: 0.24, dampingFraction: 0.78)

        static func resolve(
            _ animation: Animation,
            reduceMotion: Bool,
            context: EdithRenderContext,
            pointerOnly: Bool = false
        ) -> Animation? {
            if reduceMotion || context.frozen { return nil }
            if pointerOnly {
                let isPointer = NSApp?.currentEvent?.type == .leftMouseUp
                    || NSApp?.currentEvent?.type == .leftMouseDown
                if !isPointer { return nil }
            }
            return animation
        }

        static func resolveSystem(
            _ animation: Animation,
            context: EdithRenderContext = .live
        ) -> Animation? {
            let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            return resolve(animation, reduceMotion: reduceMotion, context: context)
        }
    }
}

// MARK: - Hairline Divider

struct EdithHairline: View {
    var color: Color = EdithBrand.hairline
    @Environment(\.displayScale) private var scale

    var body: some View {
        Rectangle()
            .fill(color)
            .frame(height: 1 / max(1, scale))
    }
}

// MARK: - Tactile Switch (EdithToggleStyle)

struct EdithToggleStyle: ToggleStyle {
    var showLabel: Bool = true

    func makeBody(configuration: Configuration) -> some View {
        EdithToggleBody(configuration: configuration, showLabel: showLabel)
    }
}

private struct EdithToggleBody: View {
    let configuration: ToggleStyleConfiguration
    let showLabel: Bool

    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.edithRenderContext) private var renderContext

    @State private var hovering = false
    @FocusState private var focused: Bool

    var body: some View {
        Button {
            guard enabled else { return }
            let anim = EdithTokens.Motion.resolve(
                EdithTokens.Motion.toggle,
                reduceMotion: reduceMotion,
                context: renderContext,
                pointerOnly: true
            )
            withAnimation(anim) {
                configuration.isOn.toggle()
            }
        } label: {
            if showLabel {
                HStack(spacing: EdithTokens.Space.sm) {
                    configuration.label
                    Spacer(minLength: EdithTokens.Space.sm)
                    EdithSwitchTrack(
                        isOn: configuration.isOn,
                        hovering: hovering && enabled,
                        focused: focused && enabled
                    )
                }
                .frame(minHeight: EdithTokens.Size.control)
                .contentShape(Rectangle())
            } else {
                EdithSwitchTrack(
                    isOn: configuration.isOn,
                    hovering: hovering && enabled,
                    focused: focused && enabled
                )
                .frame(width: 34, height: EdithTokens.Size.control)
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(EdithTogglePressStyle())
        .focused($focused)
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.45)
        .onHover { hovering = $0 }
        .accessibilityRepresentation {
            Toggle(isOn: configuration.$isOn) {
                configuration.label
            }
            .toggleStyle(.checkbox)
            .disabled(!enabled)
        }
    }
}

private struct EdithTogglePressStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.edithRenderContext) private var renderContext

    func makeBody(configuration: Configuration) -> some View {
        let isPointer = NSApp?.currentEvent?.type == .leftMouseDown
            || NSApp?.currentEvent?.type == .leftMouseDragged
        configuration.label
            .environment(
                \.edithSwitchPressed,
                enabled && configuration.isPressed && !reduceMotion && !renderContext.frozen && isPointer
            )
    }
}

private struct EdithSwitchPressedKey: EnvironmentKey {
    static let defaultValue = false
}

private extension EnvironmentValues {
    var edithSwitchPressed: Bool {
        get { self[EdithSwitchPressedKey.self] }
        set { self[EdithSwitchPressedKey.self] = newValue }
    }
}

private struct EdithSwitchTrack: View {
    let isOn: Bool
    let hovering: Bool
    let focused: Bool

    @Environment(\.displayScale) private var scale
    @Environment(\.edithSwitchPressed) private var pressed
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.edithRenderContext) private var renderContext

    var body: some View {
        let track = isOn ? EdithBrand.accent : EdithBrand.sunken
        let thumb = isOn ? EdithBrand.accentInk : EdithBrand.muted
        let hairlineWidth = 1 / max(1, scale)

        Capsule()
            .fill(track)
            .frame(width: 34, height: 20)
            .overlay {
                Capsule().fill(hovering ? EdithBrand.hover : .clear)
            }
            .overlay {
                Capsule().strokeBorder(
                    isOn
                        ? EdithBrand.accentInk.opacity(0.12)
                        : (hovering ? EdithBrand.hoverBorder : EdithBrand.inputBorder),
                    lineWidth: hairlineWidth
                )
            }
            .overlay(alignment: .leading) {
                Circle()
                    .fill(thumb)
                    .frame(width: 16, height: 16)
                    .overlay {
                        Circle().strokeBorder(
                            EdithBrand.ink.opacity(0.12),
                            lineWidth: hairlineWidth
                        )
                    }
                    .shadow(
                        color: Color.black.opacity(0.20),
                        radius: 1.25,
                        x: 0,
                        y: 1
                    )
                    .scaleEffect(
                        x: pressed ? 1.125 : 1,
                        y: 1,
                        anchor: isOn ? .trailing : .leading
                    )
                    .animation(
                        reduceMotion || renderContext.frozen ? nil : EdithTokens.Motion.press,
                        value: pressed
                    )
                    .offset(x: isOn ? 16 : 2)
            }
            .overlay {
                if focused {
                    Capsule()
                        .stroke(EdithBrand.accent, lineWidth: 2)
                        .padding(-3)
                }
            }
            .accessibilityHidden(true)
    }
}

// MARK: - EdithCard

struct EdithCard<Content: View>: View {
    enum Fill {
        case surface
        case raised
        case sunken
    }

    enum Tone {
        case neutral
        case accent
        case warning
        case danger
    }

    var fill: Fill = .surface
    var tone: Tone = .neutral
    var padding: CGFloat = EdithTokens.Space.md
    var spacing: CGFloat = EdithTokens.Space.sm
    var radius: CGFloat = EdithTokens.Radius.card
    @ViewBuilder let content: () -> Content

    @Environment(\.displayScale) private var scale
    @Environment(\.colorScheme) private var colorScheme

    private var fillColor: Color {
        switch fill {
        case .surface: return EdithBrand.surface
        case .raised: return EdithBrand.raised
        case .sunken: return EdithBrand.sunken
        }
    }

    private var borderColor: Color {
        switch tone {
        case .neutral: return EdithBrand.hairline
        case .accent: return EdithBrand.accent.opacity(0.38)
        case .warning: return EdithBrand.warning.opacity(0.42)
        case .danger: return EdithBrand.danger.opacity(0.42)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: spacing) {
            content()
        }
        .padding(padding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(fillColor, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .strokeBorder(borderColor, lineWidth: 1 / max(1, scale))
        )
        .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
        .modifier(EdithCardLightShadowModifier(enabled: fill == .surface && colorScheme == .light))
    }
}

private struct EdithCardLightShadowModifier: ViewModifier {
    let enabled: Bool

    @ViewBuilder
    func body(content: Content) -> some View {
        if enabled {
            content.shadow(color: Color.black.opacity(0.045), radius: 3, x: 0, y: 1)
        } else {
            content
        }
    }
}

// MARK: - EdithSectionHeader

struct EdithSectionHeader<Trailing: View>: View {
    let title: String
    var systemImage: String? = nil
    var tone: Color = EdithBrand.ink
    var count: Int? = nil
    @ViewBuilder let trailing: () -> Trailing

    init(
        _ title: String,
        systemImage: String? = nil,
        tone: Color = EdithBrand.ink,
        count: Int? = nil,
        @ViewBuilder trailing: @escaping () -> Trailing
    ) {
        self.title = title
        self.systemImage = systemImage
        self.tone = tone
        self.count = count
        self.trailing = trailing
    }

    var body: some View {
        HStack(alignment: .center, spacing: EdithTokens.Space.sm) {
            HStack(alignment: .center, spacing: EdithTokens.Space.xs) {
                if let systemImage {
                    Image(systemName: systemImage)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(tone == EdithBrand.ink ? EdithBrand.muted : tone)
                        .frame(width: EdithTokens.Size.icon, alignment: .center)
                }
                Text(title)
                    .font(EdithTokens.Typography.section)
                    .foregroundStyle(tone)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if let count {
                    EdithPill("\(count)", tone: .neutral, shape: .chip, numeric: true)
                }
            }
            Spacer(minLength: EdithTokens.Space.sm)
            trailing()
                .fixedSize(horizontal: true, vertical: false)
        }
    }
}

extension EdithSectionHeader where Trailing == EmptyView {
    init(
        _ title: String,
        systemImage: String? = nil,
        tone: Color = EdithBrand.ink,
        count: Int? = nil
    ) {
        self.init(title, systemImage: systemImage, tone: tone, count: count) {
            EmptyView()
        }
    }
}

// MARK: - EdithPill

struct EdithPill: View {
    enum Tone {
        case neutral
        case accent
        case success
        case warning
        case danger
        case observed
        case reported
        case readOnly
        case unverified
    }

    enum Shape {
        case chip
        case capsule
    }

    let text: String
    var tone: Tone = .neutral
    var shape: Shape = .chip
    var systemImage: String? = nil
    var showDot: Bool = false
    var numeric: Bool = false

    @Environment(\.displayScale) private var scale

    init(
        _ text: String,
        tone: Tone = .neutral,
        shape: Shape = .chip,
        systemImage: String? = nil,
        showDot: Bool = false,
        numeric: Bool = false
    ) {
        self.text = text
        self.tone = tone
        self.shape = shape
        self.systemImage = systemImage
        self.showDot = showDot
        self.numeric = numeric
    }

    private var foreground: Color {
        switch tone {
        case .neutral, .readOnly, .unverified: return EdithBrand.muted
        case .accent, .observed: return EdithBrand.accentText
        case .success: return EdithBrand.success
        case .warning: return EdithBrand.warning
        case .danger: return EdithBrand.danger
        case .reported: return EdithBrand.ink
        }
    }

    private var background: Color {
        switch tone {
        case .neutral, .readOnly, .unverified, .reported: return EdithBrand.raised
        case .accent, .observed, .success: return EdithBrand.accentTint
        case .warning: return EdithBrand.warningTint
        case .danger: return EdithBrand.dangerTint
        }
    }

    private var border: Color {
        switch tone {
        case .neutral, .readOnly, .unverified, .reported: return EdithBrand.hairline
        case .accent, .observed, .success, .warning, .danger: return .clear
        }
    }

    private var resolvedSymbol: String? {
        if let systemImage { return systemImage }
        switch tone {
        case .observed: return "eye"
        case .reported: return "text.bubble"
        case .unverified: return "questionmark.circle"
        default: return nil
        }
    }

    var body: some View {
        let hairline = 1 / max(1, scale)
        HStack(spacing: EdithTokens.Space.xs) {
            if showDot {
                Circle()
                    .fill(foreground)
                    .frame(width: 5, height: 5)
            } else if let symbol = resolvedSymbol {
                Image(systemName: symbol)
                    .font(.system(size: 9.5, weight: .medium))
                    .foregroundStyle(foreground)
            }
            Text(text)
                .font(numeric ? EdithTokens.Typography.count : EdithTokens.Typography.compact)
                .foregroundStyle(foreground)
                .lineLimit(1)
        }
        .padding(.horizontal, shape == .capsule ? 8 : 6)
        .padding(.vertical, shape == .capsule ? 3 : 2)
        .frame(minHeight: shape == .capsule ? 22 : 20)
        .background {
            if shape == .capsule {
                Capsule().fill(background)
            } else {
                RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                    .fill(background)
            }
        }
        .overlay {
            if border != .clear {
                if shape == .capsule {
                    Capsule().strokeBorder(border, lineWidth: hairline)
                } else {
                    RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                        .strokeBorder(border, lineWidth: hairline)
                }
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }
}

// MARK: - EdithPixelLoader

struct EdithPixelLoader: View {
    enum Variant: CaseIterable {
        case dots
        case orbit
        case drive
    }

    let variant: Variant
    var size: CGFloat = EdithTokens.Size.loader
    var label: String = "Working"
    var active: Bool = true
    var fixedPhase: Double? = nil
    var tint: Color = EdithBrand.accent
    var accessible: Bool = true

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.edithRenderContext) private var renderContext
    @Environment(\.scenePhase) private var scenePhase

    static func phaseMap(for variant: Variant) -> [Int?] {
        switch variant {
        case .dots:
            return [nil, nil, nil, 0, 1, 2, nil, nil, nil]
        case .orbit:
            return [0, 1, 2, 7, nil, 3, 6, 5, 4]
        case .drive:
            return [2, 3, 4, 1, 2, 3, 0, 1, 2]
        }
    }

    private var phases: [Int?] {
        Self.phaseMap(for: variant)
    }

    private var duration: Double {
        switch variant {
        case .dots: return 0.84
        case .orbit: return 1.12
        case .drive: return 0.96
        }
    }

    var body: some View {
        Group {
            if reduceMotion || !active {
                grid(phase: nil)
            } else if let fixedPhase {
                grid(phase: fixedPhase)
            } else if renderContext.frozen {
                grid(phase: 0.25)
            } else if scenePhase == .background {
                grid(phase: nil)
            } else {
                TimelineView(.animation(minimumInterval: 1.0 / 20)) { context in
                    let time = context.date.timeIntervalSinceReferenceDate
                    grid(phase: time / duration)
                }
            }
        }
        .frame(width: size, height: size)
        .modifier(EdithLoaderAccessibility(accessible: accessible, label: label))
    }

    private func grid(phase: Double?) -> some View {
        let cell = size / 4
        let gap = size / 8

        return VStack(spacing: gap) {
            ForEach(0..<3, id: \.self) { row in
                HStack(spacing: gap) {
                    ForEach(0..<3, id: \.self) { column in
                        let index = row * 3 + column
                        let step = phases[index]

                        RoundedRectangle(
                            cornerRadius: variant == .dots ? cell / 2 : 1,
                            style: .continuous
                        )
                        .fill(tint)
                        .frame(width: cell, height: cell)
                        .opacity(Self.cellOpacity(variant: variant, phase: phase, step: step))
                    }
                }
            }
        }
    }

    static func cellOpacity(variant: Variant, phase: Double?, step: Int?) -> Double {
        guard let step else {
            return variant == .dots ? 0 : 0.14
        }
        guard let phase else { return 0.78 }
        let offset = Double(step) / 8.0
        let wave = (cos((phase - offset) * 2 * .pi) + 1) / 2
        return 0.24 + 0.76 * pow(wave, 3)
    }
}

private struct EdithLoaderAccessibility: ViewModifier {
    let accessible: Bool
    let label: String

    func body(content: Content) -> some View {
        if accessible {
            content
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(label)
        } else {
            content.accessibilityHidden(true)
        }
    }
}

// MARK: - EdithButtonStyles

enum EdithButtonSize {
    case regular
    case compact

    var minHeight: CGFloat {
        switch self {
        case .regular: return EdithTokens.Size.control
        case .compact: return EdithTokens.Size.compactControl
        }
    }

    var radius: CGFloat {
        switch self {
        case .regular: return EdithTokens.Radius.control
        case .compact: return EdithTokens.Radius.chip
        }
    }

    var horizontalPadding: CGFloat {
        switch self {
        case .regular: return EdithTokens.Space.md
        case .compact: return EdithTokens.Space.sm
        }
    }

    var font: Font {
        switch self {
        case .regular: return EdithTokens.Typography.action
        case .compact: return EdithTokens.Typography.compact
        }
    }
}

private enum EdithButtonVariant {
    case primary
    case secondary
    case quiet
    case danger
}

struct EdithPrimaryButtonStyle: ButtonStyle {
    var size: EdithButtonSize = .regular
    var fullWidth: Bool = false
    var isLoading: Bool = false
    var loadingVariant: EdithPixelLoader.Variant = .drive

    func makeBody(configuration: Configuration) -> some View {
        EdithStyledButtonBody(
            configuration: configuration,
            variant: .primary,
            size: size,
            fullWidth: fullWidth,
            isLoading: isLoading,
            loadingVariant: loadingVariant
        )
    }
}

struct EdithSecondaryButtonStyle: ButtonStyle {
    var size: EdithButtonSize = .regular
    var fullWidth: Bool = false
    var isLoading: Bool = false
    var loadingVariant: EdithPixelLoader.Variant = .dots

    func makeBody(configuration: Configuration) -> some View {
        EdithStyledButtonBody(
            configuration: configuration,
            variant: .secondary,
            size: size,
            fullWidth: fullWidth,
            isLoading: isLoading,
            loadingVariant: loadingVariant
        )
    }
}

struct EdithQuietButtonStyle: ButtonStyle {
    var size: EdithButtonSize = .compact
    var active: Bool = false
    var fullWidth: Bool = false
    var isLoading: Bool = false
    var loadingVariant: EdithPixelLoader.Variant = .dots

    func makeBody(configuration: Configuration) -> some View {
        EdithStyledButtonBody(
            configuration: configuration,
            variant: .quiet,
            size: size,
            fullWidth: fullWidth,
            isLoading: isLoading,
            loadingVariant: loadingVariant,
            active: active
        )
    }
}

struct EdithDangerButtonStyle: ButtonStyle {
    var size: EdithButtonSize = .regular
    var fullWidth: Bool = false
    var isLoading: Bool = false
    var loadingVariant: EdithPixelLoader.Variant = .dots

    func makeBody(configuration: Configuration) -> some View {
        EdithStyledButtonBody(
            configuration: configuration,
            variant: .danger,
            size: size,
            fullWidth: fullWidth,
            isLoading: isLoading,
            loadingVariant: loadingVariant
        )
    }
}

private struct EdithStyledButtonBody: View {
    let configuration: ButtonStyle.Configuration
    let variant: EdithButtonVariant
    let size: EdithButtonSize
    let fullWidth: Bool
    let isLoading: Bool
    let loadingVariant: EdithPixelLoader.Variant
    var active: Bool = false

    @Environment(\.isEnabled) private var enabled
    @Environment(\.displayScale) private var scale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.edithRenderContext) private var renderContext

    @State private var hovering = false

    private var pressed: Bool {
        enabled && configuration.isPressed
    }

    private var foregroundColor: Color {
        switch variant {
        case .primary:
            return EdithBrand.accentInk
        case .secondary:
            return EdithBrand.ink
        case .quiet:
            if active { return EdithBrand.accentText }
            return hovering ? EdithBrand.ink : EdithBrand.muted
        case .danger:
            return EdithBrand.danger
        }
    }

    private var backgroundColor: Color {
        switch variant {
        case .primary:
            if pressed { return EdithBrand.accentPress }
            if hovering { return EdithBrand.accent.opacity(0.92) }
            return EdithBrand.accent
        case .secondary:
            if pressed { return EdithBrand.press }
            if hovering { return EdithBrand.hoverSurface }
            return EdithBrand.surface
        case .quiet:
            if active { return EdithBrand.accentTint }
            if pressed { return EdithBrand.press }
            if hovering { return EdithBrand.hover }
            return .clear
        case .danger:
            if pressed { return EdithBrand.dangerTint }
            if hovering { return EdithBrand.dangerHover }
            return .clear
        }
    }

    private var borderColor: Color {
        switch variant {
        case .primary:
            return pressed ? EdithBrand.accentPress : EdithBrand.accent
        case .secondary:
            return hovering ? EdithBrand.hoverBorder : EdithBrand.inputBorder.opacity(0.65)
        case .quiet:
            return active ? EdithBrand.accent.opacity(0.28) : .clear
        case .danger:
            return EdithBrand.danger.opacity(hovering ? 0.55 : 0.35)
        }
    }

    private var isPillButton: Bool {
        variant == .primary || variant == .secondary || variant == .danger
    }

    var body: some View {
        let hairline = 1 / max(1, scale)
        let shouldScale = pressed && !reduceMotion && !renderContext.frozen

        HStack(spacing: EdithTokens.Space.sm) {
            if isLoading {
                EdithPixelLoader(
                    variant: loadingVariant,
                    size: EdithTokens.Size.loader,
                    label: "Working",
                    tint: variant == .primary ? EdithBrand.accentInk : EdithBrand.accent,
                    accessible: false
                )
            }
            configuration.label
                .labelStyle(.titleAndIcon)
                .lineLimit(1)
        }
        .font(variant == .primary ? EdithTokens.Typography.actionStrong : size.font)
        .foregroundStyle(foregroundColor)
        .padding(.horizontal, isPillButton ? max(size.horizontalPadding, 12) : size.horizontalPadding)
        .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: size.minHeight, maxHeight: size.minHeight)
        .fixedSize(horizontal: !fullWidth, vertical: true)
        .background {
            if isPillButton {
                Capsule().fill(backgroundColor)
            } else {
                RoundedRectangle(cornerRadius: size.radius, style: .continuous)
                    .fill(backgroundColor)
            }
        }
        .overlay {
            if borderColor != .clear {
                if isPillButton {
                    Capsule().strokeBorder(borderColor, lineWidth: hairline)
                } else {
                    RoundedRectangle(cornerRadius: size.radius, style: .continuous)
                        .strokeBorder(borderColor, lineWidth: hairline)
                }
            }
        }
        .clipShape(isPillButton ? AnyShape(Capsule()) : AnyShape(RoundedRectangle(cornerRadius: size.radius, style: .continuous)))
        .contentShape(isPillButton ? AnyShape(Capsule()) : AnyShape(RoundedRectangle(cornerRadius: size.radius, style: .continuous)))
        .scaleEffect(shouldScale ? 0.985 : 1.0)
        .animation(
            reduceMotion || renderContext.frozen ? nil : EdithTokens.Motion.press,
            value: shouldScale
        )
        .opacity(enabled ? 1 : 0.45)
        .onHover { hovering = $0 }
    }
}

struct EdithIconButtonStyle: ButtonStyle {
    var active: Bool = false
    var size: CGFloat = EdithTokens.Size.control
    var radius: CGFloat = EdithTokens.Radius.control
    var quiet: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        EdithIconButtonBody(
            configuration: configuration,
            active: active,
            size: size,
            radius: radius,
            quiet: quiet
        )
    }
}

private struct EdithIconButtonBody: View {
    let configuration: ButtonStyle.Configuration
    let active: Bool
    let size: CGFloat
    let radius: CGFloat
    let quiet: Bool

    @Environment(\.isEnabled) private var enabled
    @Environment(\.displayScale) private var scale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.edithRenderContext) private var renderContext

    @State private var hovering = false

    var body: some View {
        let pressed = enabled && configuration.isPressed
        let shouldScale = pressed && !reduceMotion && !renderContext.frozen
        let hairline = 1 / max(1, scale)

        let bg: Color = {
            if active { return EdithBrand.accentTint }
            if pressed { return EdithBrand.press }
            if hovering { return quiet ? EdithBrand.hover : EdithBrand.hoverSurface }
            return quiet ? .clear : EdithBrand.raised
        }()

        let border: Color = {
            if active { return EdithBrand.accent.opacity(0.40) }
            if quiet { return hovering ? EdithBrand.hairline : .clear }
            return hovering ? EdithBrand.hoverBorder : EdithBrand.hairline
        }()

        configuration.label
            .foregroundStyle(active ? EdithBrand.accentText : (hovering ? EdithBrand.ink : EdithBrand.muted))
            .frame(width: size, height: size)
            .background(bg, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay {
                if border != .clear {
                    RoundedRectangle(cornerRadius: radius, style: .continuous)
                        .strokeBorder(border, lineWidth: hairline)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
            .scaleEffect(shouldScale ? 0.985 : 1.0)
            .animation(
                reduceMotion || renderContext.frozen ? nil : EdithTokens.Motion.press,
                value: shouldScale
            )
            .opacity(enabled ? 1 : 0.45)
            .onHover { hovering = $0 }
    }
}

// MARK: - EdithTextField

struct EdithTextField: View {
    let placeholder: String
    @Binding var text: String
    var minHeight: CGFloat = EdithTokens.Size.control
    var radius: CGFloat = EdithTokens.Radius.control
    var fill: Color = EdithBrand.field
    var onSubmit: (() -> Void)? = nil

    @Environment(\.edithRenderContext) private var renderContext
    @Environment(\.displayScale) private var scale
    @Environment(\.isEnabled) private var isEnabled
    @FocusState private var isFocused: Bool

    var body: some View {
        let hairline = 1 / max(1, scale)
        let focused = isFocused && isEnabled && !renderContext.frozen
        Group {
            if renderContext.frozen {
                Text(text.isEmpty ? placeholder : text)
                    .font(EdithTokens.Typography.body)
                    .foregroundStyle(text.isEmpty ? EdithBrand.muted : EdithBrand.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, minHeight: minHeight, alignment: .leading)
            } else {
                TextField(placeholder, text: $text)
                    .textFieldStyle(.plain)
                    .font(EdithTokens.Typography.body)
                    .foregroundStyle(EdithBrand.ink)
                    .frame(maxWidth: .infinity, minHeight: minHeight, alignment: .leading)
                    .focused($isFocused)
                    .onSubmit {
                        onSubmit?()
                    }
            }
        }
        .padding(.horizontal, EdithTokens.Space.sm)
        .background(fill, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .strokeBorder(
                    focused ? EdithBrand.accent : EdithBrand.inputBorder.opacity(0.65),
                    lineWidth: focused ? max(1.5, hairline) : hairline
                )
        )
        .opacity(isEnabled ? 1 : 0.55)
    }
}

// MARK: - EdithEmptyState

struct EdithEmptyState<Action: View>: View {
    let systemImage: String
    let title: String
    let description: String
    @ViewBuilder let action: () -> Action

    @Environment(\.displayScale) private var scale

    init(
        systemImage: String,
        title: String,
        description: String,
        @ViewBuilder action: @escaping () -> Action
    ) {
        self.systemImage = systemImage
        self.title = title
        self.description = description
        self.action = action
    }

    var body: some View {
        let hairline = 1 / max(1, scale)
        EdithCard(fill: .surface, tone: .neutral, padding: EdithTokens.Space.md, spacing: EdithTokens.Space.sm) {
            HStack(alignment: .top, spacing: EdithTokens.Space.sm) {
                ZStack {
                    RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                        .fill(EdithBrand.raised)
                        .overlay(
                            RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                                .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                        )
                    Image(systemName: systemImage)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(EdithBrand.muted)
                }
                .frame(width: EdithTokens.Size.mark, height: EdithTokens.Size.mark)

                VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                    Text(title)
                        .font(EdithTokens.Typography.bodyMedium)
                        .foregroundStyle(EdithBrand.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(description)
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            action()
        }
    }
}

extension EdithEmptyState where Action == EmptyView {
    init(
        systemImage: String,
        title: String,
        description: String
    ) {
        self.init(systemImage: systemImage, title: title, description: description) {
            EmptyView()
        }
    }
}

// MARK: - EdithNotice

struct EdithNotice<Action: View>: View {
    enum Tone {
        case neutral
        case accent
        case warning
        case danger
    }

    let tone: Tone
    let title: String
    var message: String? = nil
    var onDismiss: (() -> Void)? = nil
    @ViewBuilder let action: () -> Action

    @Environment(\.displayScale) private var scale

    init(
        tone: Tone,
        title: String,
        message: String? = nil,
        onDismiss: (() -> Void)? = nil,
        @ViewBuilder action: @escaping () -> Action
    ) {
        self.tone = tone
        self.title = title
        self.message = message
        self.onDismiss = onDismiss
        self.action = action
    }

    private var iconName: String {
        switch tone {
        case .neutral: return "info.circle"
        case .accent: return "checkmark.circle"
        case .warning: return "exclamationmark.triangle"
        case .danger: return "exclamationmark.octagon"
        }
    }

    private var iconColor: Color {
        switch tone {
        case .neutral: return EdithBrand.muted
        case .accent: return EdithBrand.accent
        case .warning: return EdithBrand.warning
        case .danger: return EdithBrand.danger
        }
    }

    private var fillColor: Color {
        switch tone {
        case .neutral: return EdithBrand.raised
        case .accent: return EdithBrand.accentTint
        case .warning: return EdithBrand.warningTint
        case .danger: return EdithBrand.dangerTint
        }
    }

    private var borderColor: Color {
        switch tone {
        case .neutral: return EdithBrand.hairline
        case .accent: return EdithBrand.accent.opacity(0.32)
        case .warning: return EdithBrand.warning.opacity(0.36)
        case .danger: return EdithBrand.danger.opacity(0.38)
        }
    }

    var body: some View {
        let hairline = 1 / max(1, scale)
        VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
            HStack(alignment: .top, spacing: EdithTokens.Space.sm) {
                Image(systemName: iconName)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(iconColor)
                    .frame(width: 14, height: 16, alignment: .center)

                VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                    Text(title)
                        .font(EdithTokens.Typography.compact)
                        .foregroundStyle(tone == .danger ? EdithBrand.danger : EdithBrand.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    if let message, !message.isEmpty {
                        Text(message)
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if let onDismiss {
                    Button(action: onDismiss) {
                        Image(systemName: "xmark")
                            .font(.system(size: 9.5, weight: .semibold))
                    }
                    .buttonStyle(EdithIconButtonStyle(size: 22, radius: EdithTokens.Radius.chip, quiet: true))
                    .help("Dismiss notice")
                    .accessibilityLabel("Dismiss notice")
                }
            }
            action()
        }
        .padding(EdithTokens.Space.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(fillColor, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous)
                .strokeBorder(borderColor, lineWidth: hairline)
        )
    }
}

extension EdithNotice where Action == EmptyView {
    init(
        tone: Tone,
        title: String,
        message: String? = nil,
        onDismiss: (() -> Void)? = nil
    ) {
        self.init(tone: tone, title: title, message: message, onDismiss: onDismiss) {
            EmptyView()
        }
    }
}

// MARK: - Component Showcase (for Snapshot Verification)

#if DEBUG
struct EdithDesignSystemShowcase: View {
    @State private var switchOn = true
    @State private var switchOff = false
    @State private var permKeyboard = true
    @State private var permSessions = false

    var body: some View {
        VStack(alignment: .leading, spacing: EdithTokens.Space.lg) {
            VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
                EdithSectionHeader("Palette", systemImage: "paintpalette")
                EdithCard {
                    HStack(spacing: EdithTokens.Space.sm) {
                        swatch("Canvas", EdithBrand.canvas)
                        swatch("Surface", EdithBrand.surface)
                        swatch("Raised", EdithBrand.raised)
                        swatch("Sunken", EdithBrand.sunken)
                    }
                    HStack(spacing: EdithTokens.Space.sm) {
                        swatch("Ink", EdithBrand.ink)
                        swatch("Muted", EdithBrand.muted)
                        swatch("Accent", EdithBrand.accent)
                        swatch("Warning", EdithBrand.warning)
                        swatch("Danger", EdithBrand.danger)
                    }
                }
            }

            VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
                EdithSectionHeader("Headers and pills", systemImage: "tag", count: 4)
                EdithCard {
                    WrapChipFlow(spacing: EdithTokens.Space.xs) {
                        EdithPill("Observed", tone: .observed, shape: .chip)
                        EdithPill("Agent-reported", tone: .reported, shape: .chip)
                        EdithPill("Read-only", tone: .readOnly, shape: .chip)
                        EdithPill("Unverified", tone: .unverified, shape: .chip)
                    }
                    WrapChipFlow(spacing: EdithTokens.Space.xs) {
                        EdithPill("Online", tone: .success, shape: .capsule, showDot: true)
                        EdithPill("Waiting", tone: .warning, shape: .capsule, showDot: true)
                        EdithPill("Blocked", tone: .danger, shape: .capsule, showDot: true)
                        EdithPill("12", tone: .neutral, shape: .chip, numeric: true)
                    }
                }
            }

            VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
                EdithSectionHeader("Buttons", systemImage: "rectangle.and.hand.point.up.left")
                EdithCard {
                    HStack(spacing: EdithTokens.Space.sm) {
                        Button("Primary") {}
                            .buttonStyle(EdithPrimaryButtonStyle())
                        Button("Secondary") {}
                            .buttonStyle(EdithSecondaryButtonStyle())
                        Button("Quiet") {}
                            .buttonStyle(EdithQuietButtonStyle(size: .regular))
                        Button("Danger") {}
                            .buttonStyle(EdithDangerButtonStyle())
                    }
                    HStack(spacing: EdithTokens.Space.sm) {
                        Button("Saving") {}
                            .buttonStyle(EdithPrimaryButtonStyle(isLoading: true, loadingVariant: .drive))
                        Button("Disabled") {}
                            .buttonStyle(EdithSecondaryButtonStyle())
                            .disabled(true)
                        Button {} label: {
                            Image(systemName: "slider.horizontal.3")
                                .font(.system(size: 13, weight: .medium))
                        }
                        .buttonStyle(EdithIconButtonStyle(active: true))
                        .accessibilityLabel("Active icon")
                    }
                }
            }

            VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
                EdithSectionHeader("Switches and loaders", systemImage: "switch.2")
                EdithCard {
                    Toggle("Terminal keyboard", isOn: $switchOn)
                        .toggleStyle(EdithToggleStyle())
                    Toggle("Start sessions", isOn: $switchOff)
                        .toggleStyle(EdithToggleStyle())
                    Toggle("Disabled switch", isOn: .constant(true))
                        .toggleStyle(EdithToggleStyle())
                        .disabled(true)
                    EdithHairline()
                    HStack(spacing: EdithTokens.Space.lg) {
                        HStack(spacing: EdithTokens.Space.sm) {
                            EdithPixelLoader(variant: .dots, size: 16, fixedPhase: 0.25)
                            Text("Dots").font(EdithTokens.Typography.metadata).foregroundStyle(EdithBrand.muted)
                        }
                        HStack(spacing: EdithTokens.Space.sm) {
                            EdithPixelLoader(variant: .drive, size: 16, fixedPhase: 0.35)
                            Text("Drive").font(EdithTokens.Typography.metadata).foregroundStyle(EdithBrand.muted)
                        }
                        HStack(spacing: EdithTokens.Space.sm) {
                            EdithPixelLoader(variant: .orbit, size: 16, fixedPhase: 0.45)
                            Text("Orbit").font(EdithTokens.Typography.metadata).foregroundStyle(EdithBrand.muted)
                        }
                    }
                }
            }

            VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
                EdithSectionHeader("Notices and empty states", systemImage: "bell.badge")
                EdithNotice(tone: .accent, title: "Connected on this Mac", message: "Permissions synced to your workspace.")
                EdithNotice(tone: .warning, title: "Account sync pending", message: "Permissions were saved on this Mac.")
                EdithNotice(tone: .danger, title: "Permission save failed", message: "Check Edith on this Mac and retry.")
                EdithEmptyState(
                    systemImage: "desktopcomputer",
                    title: "No local tools detected",
                    description: "Install a supported app or CLI."
                )
            }

            VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
                EdithSectionHeader("Wrapping permission controls", systemImage: "iphone")
                EdithCard {
                    Text("Studio MacBook Pro — Remote QA Device With a Very Long Name")
                        .font(EdithTokens.Typography.bodyMedium)
                        .foregroundStyle(EdithBrand.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    EdithHairline()
                    RemotePermissionControls(
                        terminalKeyboard: $permKeyboard,
                        startSessions: $permSessions,
                        showHelperText: true,
                        showBaselineCaption: true
                    )
                }
            }
        }
        .padding(EdithTokens.Space.lg)
        .frame(width: EdithTokens.Size.popover, alignment: .topLeading)
        .background(EdithBrand.canvas)
        .foregroundStyle(EdithBrand.ink)
    }

    private func swatch(_ name: String, _ color: Color) -> some View {
        VStack(spacing: EdithTokens.Space.xs) {
            RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                .fill(color)
                .frame(height: 24)
                .overlay(
                    RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                        .strokeBorder(EdithBrand.hairlineStrong, lineWidth: 1)
                )
            Text(name)
                .font(EdithTokens.Typography.metadata)
                .foregroundStyle(EdithBrand.muted)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity)
    }
}
#endif
