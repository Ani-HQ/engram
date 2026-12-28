import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

private enum EdithHaptics {
    static func impact(_ style: Int = 1) {
        #if canImport(UIKit)
        let mapped: UIImpactFeedbackGenerator.FeedbackStyle
        switch style {
        case 0: mapped = .light
        case 2: mapped = .soft
        default: mapped = .medium
        }
        UIImpactFeedbackGenerator(style: mapped).impactOccurred()
        #endif
    }

    static func selection() {
        #if canImport(UIKit)
        UISelectionFeedbackGenerator().selectionChanged()
        #endif
    }

    static func notify(success: Bool) {
        #if canImport(UIKit)
        UINotificationFeedbackGenerator().notificationOccurred(success ? .success : .error)
        #endif
    }
}

/// Visual phase of the Siri-for-every-agent Edith liquid-glass overlay.
enum SuperAgentPhase: Equatable {
    case idle
    case listening
    case routed(SuperAgentIntent)
    case cancelHold(tension: Double)
    case dispatching(progress: Double)
    case confirmed(message: String, target: LiveSession?)
    case error(String)

    static func == (lhs: Self, rhs: Self) -> Bool {
        switch (lhs, rhs) {
        case (.idle, .idle), (.listening, .listening):
            return true
        case (.routed(let l), .routed(let r)):
            return l == r
        case (.cancelHold(let l), .cancelHold(let r)):
            return l == r
        case (.dispatching(let l), .dispatching(let r)):
            return l == r
        case (.confirmed(let lm, let lt), .confirmed(let rm, let rt)):
            return lm == rm && lt?.id == rt?.id && lt?.epoch == rt?.epoch
        case (.error(let l), .error(let r)):
            return l == r
        default:
            return false
        }
    }
}

/// Visual palette mode for the liquid-glass perimeter ring.
private enum GlassRingMode: Equatable {
    case emerald
    case gateAmber
    case cancelCoral
    case confirmBloom
}

/// Floating bottom-center emerald glass Orb on `FleetView`.
struct EdithSuperAgentOrb: View {
    let workingCount: Int
    let waitingCount: Int
    let onTap: () -> Void
    let onLongPressVoice: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var accentColor: Color {
        waitingCount > 0 ? Theme.warning : Theme.accent
    }

    private var subtitleText: String {
        switch (workingCount, waitingCount) {
        case (0, 0): "Ready"
        case (let w, 0): "\(w) working"
        case (0, let p): "\(p) waiting"
        case (let w, let p): "\(w) live · \(p) waiting"
        }
    }

    var body: some View {
        Button {
            EdithHaptics.impact(1)
            onTap()
        } label: {
            HStack(spacing: DS.s2) {
                ZStack {
                    Circle()
                        .fill(accentColor.opacity(colorScheme == .dark ? 0.24 : 0.14))
                        .frame(width: 28, height: 28)
                    if workingCount > 0 && !reduceMotion {
                        EdithPixelLoader(variant: .orbit, size: .sm, tint: accentColor)
                    } else {
                        Image(systemName: "sparkles")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(accentColor)
                    }
                }
                VStack(alignment: .leading, spacing: 0) {
                    Text("Ask Edith")
                        .font(Theme.secondary.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .lineLimit(1)
                    Text(subtitleText)
                        .font(Theme.micro)
                        .foregroundStyle(waitingCount > 0 ? Theme.warning : Theme.muted)
                        .lineLimit(1)
                }
                Glyph("mic", size: 15)
                    .foregroundStyle(Theme.muted)
                    .padding(.leading, DS.s1)
            }
            .padding(.leading, DS.s2)
            .padding(.trailing, DS.s3)
            .frame(minHeight: 48)
            .background(
                colorScheme == .dark
                    ? Color(red: 0.055, green: 0.075, blue: 0.068).opacity(0.94)
                    : Theme.surface.opacity(0.96),
                in: Capsule()
            )
            .overlay {
                Capsule()
                    .strokeBorder(accentColor.opacity(colorScheme == .dark ? 0.55 : 0.35), lineWidth: 1.2)
            }
            .shadow(color: accentColor.opacity(colorScheme == .dark ? 0.28 : 0.16), radius: 14, x: 0, y: 6)
            .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.45 : 0.10), radius: 8, x: 0, y: 3)
        }
        .buttonStyle(TactilePressStyle(cornerRadius: 24))
        .simultaneousGesture(
            LongPressGesture(minimumDuration: 0.38).onEnded { _ in
                EdithHaptics.impact(0)
                onLongPressVoice()
            }
        )
        .accessibilityLabel("Ask Edith, \(subtitleText)")
        .accessibilityHint("Tap to open the Edith super agent overlay, or hold to speak immediately.")
    }
}

/// GPU-accelerated 120 Hz liquid-glass perimeter ring using layered AngularGradient + blur dispersion.
private struct EdithGlassPerimeterRing: View {
    let time: Double
    let intensity: Double
    let mode: GlassRingMode
    let isDark: Bool

    private var palette: [Color] {
        switch mode {
        case .emerald:
            let e = isDark ? Color(red: 0.063, green: 0.725, blue: 0.506) : Color(red: 0.059, green: 0.478, blue: 0.325)
            let m = isDark ? Color(red: 0.431, green: 0.906, blue: 0.718) : Color(red: 0.118, green: 0.678, blue: 0.478)
            let t = isDark ? Color(red: 0.176, green: 0.831, blue: 0.749) : Color(red: 0.078, green: 0.565, blue: 0.522)
            return [e, m, t, .white.opacity(isDark ? 0.88 : 0.65), m, e]
        case .gateAmber:
            let a = Color(red: 0.961, green: 0.620, blue: 0.043)
            let b = Color(red: 0.985, green: 0.785, blue: 0.320)
            return [a, b, .white.opacity(0.72), a, b, a]
        case .cancelCoral:
            let c = Color(red: 0.937, green: 0.267, blue: 0.267)
            let d = Color(red: 0.980, green: 0.480, blue: 0.320)
            return [c, d, .white.opacity(0.60), c, d, c]
        case .confirmBloom:
            let e = Color(red: 0.063, green: 0.725, blue: 0.506)
            let m = Color(red: 0.431, green: 0.906, blue: 0.718)
            return [m, .white.opacity(0.92), e, m, .white.opacity(0.85), m]
        }
    }

    var body: some View {
        let angle = Angle.radians(time * 0.85)
        let grad = AngularGradient(colors: palette, center: .center, startAngle: angle, endAngle: angle + .degrees(360))
        let shape = RoundedRectangle(cornerRadius: 46, style: .continuous)
        ZStack {
            if mode == .confirmBloom {
                RadialGradient(
                    colors: [
                        Color(red: 0.063, green: 0.725, blue: 0.506).opacity(isDark ? 0.34 : 0.20),
                        Color(red: 0.431, green: 0.906, blue: 0.718).opacity(isDark ? 0.14 : 0.08),
                        .clear,
                    ],
                    center: .center,
                    startRadius: 12,
                    endRadius: 340
                )
            }
            // Wide soft optical bloom.
            shape
                .strokeBorder(grad, lineWidth: 18)
                .blur(radius: 22)
                .opacity(min(0.88, 0.55 * intensity))
            // Offset chromatic teal/mint dispersion ring.
            shape
                .strokeBorder(grad, lineWidth: 6)
                .blur(radius: 5)
                .opacity(min(0.95, 0.75 * intensity))
                .padding(2)
            // Razor white-tinted specular rim.
            shape
                .strokeBorder(grad, lineWidth: 2.2)
                .opacity(min(1.0, 0.9 * intensity))
                .padding(3)
        }
        .drawingGroup()
    }
}

/// Fluid multi-harmonic Siri-style liquid-silk voice wave ribbon in emerald/mint.
private struct EdithSilkVoiceRibbon: View {
    let time: Double
    let level: Double
    let isDark: Bool

    var body: some View {
        Canvas(rendersAsynchronously: true) { context, size in
            let w = size.width
            let h = size.height
            guard w > 4, h > 4 else { return }
            let midY = h * 0.5
            let clampedLevel = max(0.08, min(1.0, level))

            let emerald = isDark ? Color(red: 0.063, green: 0.725, blue: 0.506) : Color(red: 0.059, green: 0.478, blue: 0.325)
            let mint = isDark ? Color(red: 0.431, green: 0.906, blue: 0.718) : Color(red: 0.118, green: 0.678, blue: 0.478)
            let teal = isDark ? Color(red: 0.176, green: 0.831, blue: 0.749) : Color(red: 0.078, green: 0.565, blue: 0.522)

            let waves: [(freq: Double, speed: Double, phase: Double, ampScale: Double, width: Double, color: Color, opacity: Double)] = [
                (2.4, 3.6, 0.0, 0.42, 12.0, emerald, 0.24),
                (3.6, -2.7, 1.1, 0.30, 8.5, teal, 0.28),
                (2.4, 3.6, 0.0, 0.42, 3.6, emerald, 0.92),
                (3.6, -2.7, 1.1, 0.30, 2.8, mint, 0.86),
                (1.9, 2.1, 2.2, 0.24, 2.0, teal, 0.80),
                (2.4, 3.6, 0.0, 0.42, 1.1, .white, isDark ? 0.85 : 0.65),
            ]

            let steps = 72
            for wave in waves {
                var path = Path()
                for i in 0...steps {
                    let u = Double(i) / Double(steps)
                    let x = u * w
                    let xn = u * 2.0 - 1.0
                    let env = exp(-xn * xn * 2.8)
                    let y = midY + sin(xn * .pi * wave.freq + time * wave.speed + wave.phase) * (h * wave.ampScale * clampedLevel * env)
                    if i == 0 {
                        path.move(to: CGPoint(x: x, y: y))
                    } else {
                        path.addLine(to: CGPoint(x: x, y: y))
                    }
                }
                context.stroke(
                    path,
                    with: .color(wave.color.opacity(wave.opacity)),
                    style: StrokeStyle(lineWidth: wave.width, lineCap: .round, lineJoin: .round)
                )
            }
        }
        .drawingGroup()
        .mask(
            LinearGradient(
                stops: [
                    .init(color: .clear, location: 0.0),
                    .init(color: .black, location: 0.16),
                    .init(color: .black, location: 0.84),
                    .init(color: .clear, location: 1.0),
                ],
                startPoint: .leading,
                endPoint: .trailing
            )
        )
    }
}

/// Expanding radial liquid-glass refraction shockwave ring on dispatch.
private struct EdithRefractionShockwave: View {
    let progress: Double
    let isDark: Bool

    var body: some View {
        GeometryReader { geo in
            let maxDim = max(geo.size.width, geo.size.height) * 1.15
            let diameter = max(24, maxDim * progress)
            let fade = max(0, 1.0 - progress)
            let mint = isDark ? Color(red: 0.431, green: 0.906, blue: 0.718) : Color(red: 0.118, green: 0.678, blue: 0.478)
            let teal = Color(red: 0.176, green: 0.831, blue: 0.749)

            ZStack {
                Circle()
                    .stroke(mint.opacity(0.42 * fade), lineWidth: 22 * fade + 4)
                    .blur(radius: 10)
                    .frame(width: diameter, height: diameter)
                Circle()
                    .stroke(teal.opacity(0.55 * fade), lineWidth: 4.5 * fade + 1)
                    .frame(width: diameter + 6, height: diameter + 6)
                Circle()
                    .stroke(Color.white.opacity(0.75 * fade), lineWidth: 2.0 * fade + 0.5)
                    .frame(width: diameter - 2, height: diameter - 2)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .allowsHitTesting(false)
    }
}

/// Elastic coral-red liquid-glass edge wave swelling from bottom-right during cancel/deny hold.
private struct EdithCancelEdgeWave: View {
    let time: Double
    let tension: Double

    var body: some View {
        let clamped = max(0, min(1, tension))
        let coral = Color(red: 0.937, green: 0.267, blue: 0.267)
        let warm = Color(red: 0.980, green: 0.480, blue: 0.300)
        ZStack {
            RadialGradient(
                colors: [
                    coral.opacity(0.58 * clamped),
                    warm.opacity(0.32 * clamped),
                    .clear,
                ],
                center: UnitPoint(x: 0.88, y: 0.90),
                startRadius: 12,
                endRadius: 180 + CGFloat(clamped) * 260
            )
            Circle()
                .stroke(
                    LinearGradient(colors: [warm.opacity(0.8 * clamped), coral.opacity(0.2 * clamped)], startPoint: .bottomTrailing, endPoint: .topLeading),
                    lineWidth: 3 + CGFloat(sin(time * 5.0)) * 1.2
                )
                .frame(width: 140 + CGFloat(clamped) * 240, height: 140 + CGFloat(clamped) * 240)
                .blur(radius: 4)
                .position(x: 340, y: 760)
                .opacity(clamped)
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
    }
}

/// Full-screen liquid-glass Edith Super-Agent overlay mirroring `@localghost`'s
/// optical glass ring, voice silk ribbon, radial refraction shockwave, elastic red-edge
/// cancel wave, and emerald checkmark confirmation bloom.
struct EdithSuperAgentOverlay: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var relay: EdithRelaySession
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @StateObject private var voice = VoiceSteerService()
    @State private var draft = ""
    @State private var phase: SuperAgentPhase = .idle
    @State private var cancelTension: Double = 0
    @State private var pulseProgress: Double = 0
    @State private var keyboardMode = false
    @FocusState private var inputFocused: Bool

    let startListeningImmediately: Bool
    let previewPhase: SuperAgentPhase?
    let previewTranscript: String?
    let onOpenSession: (LiveSession) -> Void
    let onDismiss: () -> Void

    init(
        startListeningImmediately: Bool = false,
        previewPhase: SuperAgentPhase? = nil,
        previewTranscript: String? = nil,
        onOpenSession: @escaping (LiveSession) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.startListeningImmediately = startListeningImmediately
        self.previewPhase = previewPhase
        self.previewTranscript = previewTranscript
        self.onOpenSession = onOpenSession
        self.onDismiss = onDismiss
    }

    private var activePhase: SuperAgentPhase {
        previewPhase ?? phase
    }

    private var displayTranscript: String {
        if let previewTranscript { return previewTranscript }
        if voice.isRecording || voice.isFinishing {
            return voice.transcript
        }
        return draft
    }

    private var ringMode: GlassRingMode {
        switch activePhase {
        case .cancelHold, .error:
            return .cancelCoral
        case .confirmed:
            return .confirmBloom
        case .routed(.decideGate(_, _, let approve)):
            return approve ? .gateAmber : .cancelCoral
        default:
            return relay.sessions.contains(where: { !$0.gates.isEmpty }) ? .gateAmber : .emerald
        }
    }

    private var ringIntensity: Double {
        switch activePhase {
        case .idle: 0.76
        case .listening: 1.05
        case .routed: 0.92
        case .cancelHold: 1.15
        case .dispatching: 1.25
        case .confirmed: 1.28
        case .error: 0.95
        }
    }

    private var effectiveCancelTension: Double {
        if case .cancelHold(let t) = activePhase { return t }
        return cancelTension
    }

    private var effectivePulseProgress: Double {
        if case .dispatching(let p) = activePhase { return p }
        return pulseProgress
    }

    private var coreBackground: Color {
        colorScheme == .dark
            ? Color(red: 0.028, green: 0.039, blue: 0.035)
            : Color(red: 0.968, green: 0.980, blue: 0.974)
    }

    private var workingCount: Int {
        relay.sessions.filter { $0.status == "Running" || $0.effectiveActivity?.isWorking == true }.count
    }

    private var waitingCount: Int {
        relay.sessions.reduce(0) { $0 + $1.gates.filter { !$0.submitted && $0.expiresAt > .now }.count }
    }

    var body: some View {
        TimelineView(.animation(paused: reduceMotion || previewPhase != nil)) { timeline in
            let elapsed = previewPhase != nil ? 1.35 : timeline.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 3600)
            ZStack {
                coreBackground.ignoresSafeArea()

                if !reduceMotion {
                    EdithGlassPerimeterRing(
                        time: elapsed,
                        intensity: ringIntensity,
                        mode: ringMode,
                        isDark: colorScheme == .dark
                    )
                    .ignoresSafeArea()
                    .allowsHitTesting(false)
                } else {
                    RoundedRectangle(cornerRadius: 42, style: .continuous)
                        .strokeBorder(
                            ringMode == .cancelCoral ? Theme.danger : (ringMode == .gateAmber ? Theme.warning : Theme.accent),
                            lineWidth: 2.5
                        )
                        .padding(6)
                        .ignoresSafeArea()
                        .allowsHitTesting(false)
                }

                if effectiveCancelTension > 0.01 && !reduceMotion {
                    EdithCancelEdgeWave(time: elapsed, tension: effectiveCancelTension)
                }

                VStack(spacing: DS.s5) {
                    topBar
                        .padding(.horizontal, DS.s5)
                        .padding(.top, DS.s3)

                    Spacer(minLength: DS.s4)

                    centerStage(time: elapsed)
                        .padding(.horizontal, DS.s6)

                    Spacer(minLength: DS.s4)

                    bottomControls
                        .padding(.horizontal, DS.s5)
                        .padding(.bottom, DS.s6)
                }
            }
        }
        .task {
            if previewPhase == nil && startListeningImmediately {
                await beginListening()
            }
        }
        .onChange(of: voice.transcript) { _, text in
            if !text.isEmpty {
                draft = text
            }
        }
        .onChange(of: voice.isRecording) { wasRecording, isNowRecording in
            guard previewPhase == nil else { return }
            if wasRecording && !isNowRecording && !voice.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                draft = voice.transcript
                routeCurrentPrompt()
            }
        }
        .simultaneousGesture(
            DragGesture(minimumDistance: 24)
                .onEnded { value in
                    guard previewPhase == nil else { return }
                    let dy = value.translation.height
                    let dx = abs(value.translation.width)
                    if dy > 90 && dy > dx * 1.4 {
                        EdithHaptics.impact(2)
                        voice.cancel()
                        onDismiss()
                    }
                }
        )
        .onDisappear {
            if previewPhase == nil {
                voice.cancel()
            }
        }
    }

    private var topBar: some View {
        HStack {
            HStack(spacing: DS.s2) {
                Circle()
                    .fill(waitingCount > 0 ? Theme.warning : Theme.accent)
                    .frame(width: 8, height: 8)
                Text("Edith")
                    .font(Theme.sectionTitle)
                    .foregroundStyle(Theme.ink)
                Text(waitingCount > 0 ? "\(waitingCount) waiting" : (workingCount > 0 ? "\(workingCount) live" : "Ready"))
                    .font(Theme.meta)
                    .foregroundStyle(Theme.muted)
            }
            Spacer()
            Button(action: {
                voice.cancel()
                onDismiss()
            }) {
                Glyph("x", size: 18)
                    .foregroundStyle(Theme.ink)
                    .frame(width: 40, height: 40)
                    .background(Theme.surface.opacity(0.85), in: Circle())
                    .overlay { Circle().strokeBorder(Theme.line, lineWidth: DS.hairline) }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close Edith overlay")
        }
    }

    @ViewBuilder
    private func centerStage(time: Double) -> some View {
        let waveProgress = effectivePulseProgress
        ZStack {
            VStack(spacing: DS.s4) {
                switch activePhase {
                case .idle:
                    idleCenter(time: time)
                case .listening:
                    listeningCenter(time: time)
                case .routed(let intent):
                    routedCenter(intent)
                case .cancelHold:
                    Text(displayTranscript.isEmpty ? "Release to cancel" : displayTranscript)
                        .font(.system(size: 26, weight: .semibold, design: .default))
                        .foregroundStyle(Theme.muted)
                        .multilineTextAlignment(.center)
                    StatusPill(label: "Cancel", tone: .danger, icon: "x", dot: false)
                case .dispatching:
                    Text(displayTranscript.isEmpty ? "Routing to agent…" : displayTranscript)
                        .font(.system(size: 26, weight: .semibold, design: .default))
                        .foregroundStyle(Theme.ink)
                        .multilineTextAlignment(.center)
                case .confirmed(let message, let target):
                    confirmedCenter(message: message, target: target)
                case .error(let msg):
                    EmptyStateCard(
                        glyph: "circle-alert",
                        title: "Couldn’t send",
                        message: msg,
                        actionTitle: "Try again",
                        action: { phase = .idle },
                        centered: true
                    )
                }
            }
            .scaleEffect(waveProgress > 0.01 ? 1.0 + sin(waveProgress * .pi) * 0.045 : 1.0)

            if waveProgress > 0.001 && waveProgress < 0.999 && !reduceMotion {
                EdithRefractionShockwave(progress: waveProgress, isDark: colorScheme == .dark)
            }
        }
    }

    @ViewBuilder
    private func idleCenter(time: Double) -> some View {
        VStack(spacing: DS.s4) {
            if !reduceMotion {
                EdithSilkVoiceRibbon(
                    time: time,
                    level: workingCount > 0 ? 0.30 : 0.16,
                    isDark: colorScheme == .dark
                )
                .frame(height: 88)
                .allowsHitTesting(false)
            }
            Text("What should your agents do?")
                .font(.system(size: 24, weight: .semibold))
                .foregroundStyle(Theme.ink)
                .multilineTextAlignment(.center)

            if keyboardMode {
                TextField("Tell Antigravity, ask Claude, or “status”…", text: $draft, axis: .vertical)
                    .lineLimit(1...4)
                    .font(Theme.body)
                    .padding(DS.s4)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: DS.rCard, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: DS.rCard, style: .continuous)
                            .strokeBorder(Theme.accent.opacity(0.45), lineWidth: 1)
                    }
                    .focused($inputFocused)
                    .submitLabel(.send)
                    .onSubmit { routeCurrentPrompt() }
            } else {
                VStack(spacing: DS.s2) {
                    if !relay.sessions.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: DS.s2) {
                                ForEach(relay.sessions.prefix(3)) { session in
                                    Button {
                                        EdithHaptics.selection()
                                        draft = "Tell \(session.displayTitle) to summarize progress"
                                        routeCurrentPrompt()
                                    } label: {
                                        HStack(spacing: DS.s1) {
                                            Circle()
                                                .fill(
                                                    !session.gates.isEmpty
                                                        ? Theme.warning
                                                        : (session.status == "Running" || session.effectiveActivity?.isWorking == true
                                                            ? Theme.accent
                                                            : Theme.muted)
                                                )
                                                .frame(width: 6, height: 6)
                                            BrandMark(name: session.displayTitle, size: 16)
                                            Text(session.repo ?? session.displayTitle)
                                                .font(Theme.micro.weight(.medium))
                                                .foregroundStyle(Theme.ink)
                                                .lineLimit(1)
                                        }
                                        .padding(.horizontal, DS.s2)
                                        .padding(.vertical, DS.s1)
                                        .background(Theme.surface.opacity(0.9), in: Capsule())
                                        .overlay { Capsule().strokeBorder(Theme.line, lineWidth: DS.hairline) }
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                        .padding(.bottom, DS.s1)
                    }
                    suggestionChip("What’s running?")
                    if let first = relay.sessions.first {
                        suggestionChip("Tell \(first.displayTitle) to summarize progress")
                    }
                    if relay.sessions.contains(where: { !$0.gates.isEmpty }) {
                        suggestionChip("Approve pending request")
                    }
                }
            }
        }
    }

    private func suggestionChip(_ text: String) -> some View {
        Button {
            draft = text
            routeCurrentPrompt()
        } label: {
            Text(text)
                .font(Theme.secondary.weight(.medium))
                .foregroundStyle(Theme.ink)
                .padding(.horizontal, DS.s4)
                .padding(.vertical, DS.s2)
                .background(Theme.surface.opacity(0.85), in: Capsule())
                .overlay { Capsule().strokeBorder(Theme.line, lineWidth: DS.hairline) }
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func listeningCenter(time: Double) -> some View {
        let level = previewPhase != nil ? 0.72 : Double(max(0.18, voice.audioLevel))
        VStack(spacing: DS.s4) {
            if !reduceMotion {
                EdithSilkVoiceRibbon(
                    time: time,
                    level: level,
                    isDark: colorScheme == .dark
                )
                .frame(height: 112)
                .allowsHitTesting(false)
            } else {
                EdithPixelLoader(variant: .orbit, size: .lg, tint: Theme.accent)
            }

            let text = displayTranscript
            Text(text.isEmpty ? "Listening…" : text)
                .font(.system(size: text.count > 48 ? 22 : 28, weight: .semibold))
                .foregroundStyle(text.isEmpty ? Theme.muted : Theme.ink)
                .multilineTextAlignment(.center)
                .animation(.easeOut(duration: 0.16), value: text)
        }
    }

    @ViewBuilder
    private func routedCenter(_ intent: SuperAgentIntent) -> some View {
        VStack(spacing: DS.s4) {
            switch intent {
            case .steer(let session, let prompt, _):
                HStack(spacing: DS.s2) {
                    BrandMark(name: session.displayTitle, size: 28)
                    Text(session.displayTitle)
                        .font(Theme.rowTitle)
                        .foregroundStyle(Theme.ink)
                    if let repo = session.repo {
                        Text("· \(repo)")
                            .font(Theme.meta)
                            .foregroundStyle(Theme.muted)
                    }
                }
                .padding(.horizontal, DS.s3)
                .padding(.vertical, DS.s2)
                .background(Theme.surface, in: Capsule())
                .overlay { Capsule().strokeBorder(Theme.accent.opacity(0.45), lineWidth: 1) }

                Text(prompt)
                    .font(.system(size: 24, weight: .semibold))
                    .foregroundStyle(Theme.ink)
                    .multilineTextAlignment(.center)

                if session.tier == "ObservedHook" && session.readOnly {
                    StatusPill(label: session.readOnlyReason ?? "Read-only session", tone: .warning, compact: true)
                }

            case .decideGate(let session, let gate, let approve):
                StatusPill(
                    label: approve ? "Approve once" : "Deny",
                    tone: approve ? .accent : .danger,
                    icon: approve ? "shield-check" : "shield-alert"
                )
                Text("\(session.displayTitle): \(gate.parsedSummary.body)")
                    .font(.system(size: 21, weight: .semibold))
                    .foregroundStyle(Theme.ink)
                    .multilineTextAlignment(.center)
                    .lineLimit(5)

            case .summary(let headline, let lines, _, _):
                Text(headline)
                    .font(.system(size: 24, weight: .semibold))
                    .foregroundStyle(Theme.ink)
                    .multilineTextAlignment(.center)
                VStack(alignment: .leading, spacing: DS.s2) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                        HStack(alignment: .top, spacing: DS.s2) {
                            Circle().fill(Theme.accent).frame(width: 6, height: 6).padding(.top, 6)
                            Text(line)
                                .font(Theme.secondary)
                                .foregroundStyle(Theme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .padding(DS.s4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: DS.rCard, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: DS.rCard, style: .continuous)
                        .strokeBorder(Theme.line, lineWidth: DS.hairline)
                }

            case .ambiguous(let prompt, let message, let candidates):
                Text(message)
                    .font(.system(size: 22, weight: .semibold))
                    .foregroundStyle(Theme.ink)
                    .multilineTextAlignment(.center)
                VStack(spacing: DS.s2) {
                    ForEach(candidates.prefix(4)) { session in
                        Button {
                            phase = .routed(.steer(session: session, prompt: prompt, confidence: .high))
                        } label: {
                            HStack(spacing: DS.s2) {
                                BrandMark(name: session.displayTitle, size: 24)
                                Text(session.displayTitle)
                                    .font(Theme.rowTitle)
                                    .foregroundStyle(Theme.ink)
                                if let repo = session.repo {
                                    Text("· \(repo)")
                                        .font(Theme.meta)
                                        .foregroundStyle(Theme.muted)
                                }
                                Spacer()
                                Glyph("arrow-up", size: 14)
                                    .foregroundStyle(Theme.accent)
                            }
                            .padding(.horizontal, DS.s4)
                            .padding(.vertical, DS.s3)
                            .background(Theme.surface, in: RoundedRectangle(cornerRadius: DS.rCard, style: .continuous))
                            .overlay {
                                RoundedRectangle(cornerRadius: DS.rCard, style: .continuous)
                                    .strokeBorder(Theme.line, lineWidth: DS.hairline)
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }

            case .empty(let message):
                Text(message)
                    .font(Theme.body)
                    .foregroundStyle(Theme.muted)
                    .multilineTextAlignment(.center)
            }
        }
    }

    @ViewBuilder
    private func confirmedCenter(message: String, target: LiveSession?) -> some View {
        VStack(spacing: DS.s4) {
            ZStack {
                Circle()
                    .fill(Theme.accent.opacity(colorScheme == .dark ? 0.28 : 0.16))
                    .frame(width: 84, height: 84)
                Glyph("check", size: 36)
                    .foregroundStyle(Theme.accent)
            }
            Text(message)
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(Theme.ink)
                .multilineTextAlignment(.center)
            if let target {
                Button("Open session") {
                    onDismiss()
                    onOpenSession(target)
                }
                .buttonStyle(SecondaryAction())
            }
        }
    }

    @ViewBuilder
    private var bottomControls: some View {
        switch activePhase {
        case .routed(.steer(let session, let prompt, _)):
            HStack(spacing: DS.s5) {
                cancelHoldButton()
                Spacer()
                sendCircleButton(icon: "arrow-up", label: "Send") {
                    Task { await dispatchSteer(to: session, prompt: prompt) }
                }
                .disabled(session.tier == "ObservedHook" && session.readOnly)
            }
        case .routed(.decideGate(let session, let gate, let approve)):
            HStack(spacing: DS.s5) {
                cancelHoldButton()
                Spacer()
                sendCircleButton(
                    icon: approve ? "check" : "x",
                    label: approve ? "Approve once" : "Deny",
                    destructive: !approve
                ) {
                    Task { await dispatchGate(session: session, gate: gate, approve: approve) }
                }
            }
        case .routed(.summary), .routed(.empty), .confirmed:
            Button("Done") {
                if case .confirmed = activePhase {
                    onDismiss()
                } else {
                    phase = .idle
                    draft = ""
                }
            }
            .buttonStyle(SecondaryAction())
        case .cancelHold:
            HStack(spacing: DS.s5) {
                cancelHoldButton()
                Spacer()
                sendCircleButton(icon: "arrow-up", label: "Send") {}
                    .opacity(0.45)
                    .disabled(true)
            }
        case .listening:
            HStack(spacing: DS.s5) {
                cancelHoldButton()
                Spacer()
                Button {
                    voice.stop()
                } label: {
                    Glyph("arrow-up", size: 22)
                        .foregroundStyle(Theme.accentInk)
                        .frame(width: 58, height: 58)
                        .background(Theme.accent, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Finish speaking and route command")
            }
        default:
            HStack(spacing: DS.s5) {
                Button {
                    keyboardMode.toggle()
                    inputFocused = keyboardMode
                } label: {
                    Group {
                        if keyboardMode {
                            Glyph("mic", size: 20)
                        } else {
                            Image(systemName: "keyboard")
                                .font(.system(size: 18, weight: .medium))
                        }
                    }
                    .foregroundStyle(Theme.ink)
                    .frame(width: 52, height: 52)
                    .background(Theme.surface, in: Circle())
                    .overlay { Circle().strokeBorder(Theme.line, lineWidth: DS.hairline) }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(keyboardMode ? "Switch to voice" : "Switch to keyboard")

                Spacer()

                if keyboardMode {
                    sendCircleButton(icon: "arrow-up", label: "Route command") {
                        routeCurrentPrompt()
                    }
                    .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                } else {
                    Button {
                        Task { await beginListening() }
                    } label: {
                        Glyph("mic", size: 24)
                            .foregroundStyle(Theme.accentInk)
                            .frame(width: 64, height: 64)
                            .background(Theme.accent, in: Circle())
                            .shadow(color: Theme.accent.opacity(0.35), radius: 14, x: 0, y: 6)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Start speaking to Edith")
                }
            }
        }
    }

    private func cancelHoldButton() -> some View {
        Glyph("x", size: 22)
            .foregroundStyle(Theme.danger)
            .frame(width: 56, height: 56)
            .background(Theme.danger.opacity(0.14), in: Circle())
            .overlay { Circle().strokeBorder(Theme.danger.opacity(0.45), lineWidth: 1.2) }
            .contentShape(Circle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { _ in
                        withAnimation(.easeOut(duration: 0.22)) {
                            cancelTension = 1.0
                        }
                    }
                    .onEnded { _ in
                        EdithHaptics.impact(2)
                        voice.cancel()
                        withAnimation(.easeOut(duration: 0.25)) {
                            cancelTension = 0.0
                        }
                        draft = ""
                        phase = .idle
                    }
            )
            .accessibilityLabel("Cancel")
            .accessibilityHint("Tap or hold to cancel the current command.")
    }

    private func sendCircleButton(
        icon: String,
        label: String,
        destructive: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Glyph(icon, size: 22)
                .foregroundStyle(destructive ? Color.white : Theme.accentInk)
                .frame(width: 60, height: 60)
                .background(destructive ? Theme.danger : Theme.accent, in: Circle())
                .shadow(color: (destructive ? Theme.danger : Theme.accent).opacity(0.35), radius: 14, x: 0, y: 6)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    private func beginListening() async {
        EdithHaptics.impact(0)
        draft = ""
        keyboardMode = false
        phase = .listening
        await voice.start()
        if let err = voice.errorMessage, !voice.isRecording {
            EdithHaptics.notify(success: false)
            phase = .error(err)
        }
    }

    private func routeCurrentPrompt() {
        EdithHaptics.selection()
        let intent = SuperAgentRouter.route(draft, sessions: relay.sessions, liveFeed: relay.liveFeed)
        withAnimation(reduceMotion ? nil : DS.springContent) {
            phase = .routed(intent)
        }
    }

    private func runRefractionSweep() async {
        guard !reduceMotion else { return }
        pulseProgress = 0.01
        let steps = 16
        for i in 1...steps {
            try? await Task.sleep(for: .milliseconds(22))
            pulseProgress = Double(i) / Double(steps)
        }
        pulseProgress = 0
    }

    private func dispatchSteer(to session: LiveSession, prompt: String) async {
        phase = .dispatching(progress: 0.25)
        async let sweep: Void = runRefractionSweep()
        let ok = await model.send(.steer(prompt), to: session)
        await sweep
        if !ok {
            EdithHaptics.notify(success: false)
            phase = .error(model.problem ?? "Couldn’t send to \(session.displayTitle).")
        } else {
            EdithHaptics.notify(success: true)
            draft = ""
            withAnimation(reduceMotion ? nil : DS.springContent) {
                phase = .confirmed(message: "Sent to \(session.displayTitle)", target: session)
            }
        }
    }

    private func dispatchGate(session: LiveSession, gate: SessionGate, approve: Bool) async {
        phase = .dispatching(progress: 0.25)
        async let sweep: Void = runRefractionSweep()
        let ok = await model.send(.decide(gate, approve ? .approve : .deny), to: session)
        await sweep
        if !ok {
            EdithHaptics.notify(success: false)
            phase = .error(model.problem ?? "Couldn’t deliver decision to \(session.displayTitle).")
        } else {
            EdithHaptics.notify(success: true)
            draft = ""
            withAnimation(reduceMotion ? nil : DS.springContent) {
                phase = .confirmed(
                    message: approve ? "Approved \(session.displayTitle)" : "Denied \(session.displayTitle)",
                    target: session
                )
            }
        }
    }
}
