import AppKit
import SwiftUI

// MARK: - Universal Agent Catalog & Grouping

enum EdithAgentGroup: String, Equatable, CaseIterable {
    case personal
    case coding

    var title: String {
        switch self {
        case .personal: return "Personal & everyday AI"
        case .coding: return "Work & coding tools"
        }
    }
}

enum EdithAgentCatalog {
    static func normalizedKey(_ raw: String) -> String {
        raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "_", with: "-")
            .replacingOccurrences(of: " ", with: "-")
    }

    static func friendlyLabel(for id: String, fallback: String? = nil) -> String {
        let key = normalizedKey(id)
        switch key {
        case "t3-code", "t3code", "t3":
            return "T3 Code"
        case "claude-code":
            return "Claude Code"
        case "claude-desktop":
            return "Claude"
        case "claude":
            if let fallback = fallback?.trimmingCharacters(in: .whitespacesAndNewlines),
               !fallback.isEmpty,
               fallback.lowercased() != "claude" {
                return fallback
            }
            return "Claude"
        case "chatgpt", "openai":
            return "ChatGPT"
        case "codex":
            return "Codex"
        case "antigravity", "agy":
            return "Antigravity"
        case "cursor":
            return "Cursor"
        case "cursor-agent":
            return "Cursor Agent"
        case "grok-bot", "grokbot":
            return "Grok Bot"
        case "grok":
            return "Grok"
        case "openclaw", "open-claw", "openclaw-gateway":
            return "OpenClaw"
        case "hermes", "hermes-agent", "hermesagent":
            return "Hermes"
        case "vscode", "vs-code", "visual-studio-code":
            return "VS Code"
        case "windsurf":
            return "Windsurf"
        case "gemini-cli":
            return "Gemini CLI"
        case "gemini":
            return "Gemini"
        case "opencode":
            return "OpenCode"
        case "aider":
            return "Aider"
        case "zed":
            return "Zed"
        case "cline":
            return "Cline"
        case "roo-code", "roo":
            return "Roo Code"
        case "goose":
            return "Goose"
        case "amp":
            return "Amp"
        case "devin", "devin-cli":
            return "Devin"
        case "copilot", "github-copilot", "githubcopilot":
            return "GitHub Copilot"
        default:
            if let fallback = fallback?.trimmingCharacters(in: .whitespacesAndNewlines), !fallback.isEmpty {
                return fallback
            }
            return id
        }
    }

    static func group(
        for harness: String,
        explicitGroup: String? = nil,
        category: String? = nil
    ) -> EdithAgentGroup {
        if let rawGroup = explicitGroup?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !rawGroup.isEmpty {
            switch rawGroup {
            case "personal", "everyday", "assistant", "assistants", "chat", "consumer":
                return .personal
            case "coding", "work", "dev", "developer", "cli", "ide", "engineering":
                return .coding
            default:
                break
            }
        }

        let key = normalizedKey(harness)
        let personalKeys: Set<String> = [
            "claude-desktop",
            "claude",
            "claude-web",
            "chatgpt",
            "openai",
            "grok",
            "grok-bot",
            "grokbot",
            "openclaw",
            "open-claw",
            "openclaw-gateway",
            "hermes",
            "hermes-agent",
            "hermesagent",
            "perplexity",
            "pi",
        ]
        if personalKeys.contains(key) {
            return .personal
        }

        if let cat = category?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           ["personal", "assistant", "chat", "web", "desktop_chat"].contains(cat) {
            return .personal
        }

        return .coding
    }

    static func fallbackSymbol(for harness: String, explicitSymbol: String? = nil) -> String {
        if let sym = explicitSymbol?.trimmingCharacters(in: .whitespacesAndNewlines),
           !sym.isEmpty,
           sym != "cpu" {
            return sym
        }
        let key = normalizedKey(harness)
        if key == "t3-code" || key == "t3code" || key == "t3" {
            return "curlybraces"
        }
        if group(for: harness) == .personal {
            return "sparkles"
        }
        if ["cursor", "vscode", "vs-code", "windsurf", "zed"].contains(key) {
            return "curlybraces"
        }
        return "terminal"
    }
}

struct WelcomeAgentItem: Identifiable, Equatable {
    let id: String
    let harness: String
    let label: String
    let group: EdithAgentGroup
    let installed: Bool
    let connected: Bool
    let iconSymbol: String
    let canConnectLocally: Bool

    var statusLine: String {
        if connected { return "Connected" }
        if installed { return "Installed on this Mac" }
        return "Not installed"
    }

    static func partitioned(from overview: AdminOverview?) -> (personal: [WelcomeAgentItem], coding: [WelcomeAgentItem]) {
        guard let overview else { return ([], []) }

        var items: [WelcomeAgentItem] = []
        var seenKeys = Set<String>()

        for agent in overview.localAgents {
            let key = EdithAgentCatalog.normalizedKey(agent.harness)
            seenKeys.insert(key)
            items.append(WelcomeAgentItem(
                id: "local:\(agent.harness)",
                harness: agent.harness,
                label: EdithAgentCatalog.friendlyLabel(for: agent.harness, fallback: agent.label),
                group: EdithAgentCatalog.group(for: agent.harness, explicitGroup: agent.group, category: agent.category),
                installed: agent.installed,
                connected: agent.connected,
                iconSymbol: EdithAgentCatalog.fallbackSymbol(for: agent.harness, explicitSymbol: agent.iconSymbol),
                canConnectLocally: true
            ))
        }

        for conn in overview.cloudConnections {
            let rawHarness = conn.harness ?? conn.name
            let key = EdithAgentCatalog.normalizedKey(rawHarness)
            if seenKeys.contains(key) { continue }
            seenKeys.insert(key)
            items.append(WelcomeAgentItem(
                id: "cloud:\(conn.id)",
                harness: rawHarness,
                label: EdithAgentCatalog.friendlyLabel(for: rawHarness, fallback: conn.displayName),
                group: EdithAgentCatalog.group(for: rawHarness),
                installed: true,
                connected: true,
                iconSymbol: EdithAgentCatalog.fallbackSymbol(for: rawHarness),
                canConnectLocally: false
            ))
        }

        func sortBucket(_ bucket: [WelcomeAgentItem]) -> [WelcomeAgentItem] {
            let connected = bucket.filter(\.connected)
            let installed = bucket.filter { !$0.connected && $0.installed }
            let missing = bucket.filter { !$0.connected && !$0.installed }
            return connected + installed + missing
        }

        let personal = sortBucket(items.filter { $0.group == .personal })
        let coding = sortBucket(items.filter { $0.group == .coding })
        return (personal, coding)
    }
}

// MARK: - Welcome Window Controller

@MainActor
final class EdithWelcomeWindowController: NSObject, ObservableObject, NSWindowDelegate {
    enum Step: Equatable {
        case signIn
        case setup
    }

    static let defaultSize = CGSize(width: 560, height: 684)
    static let completedKey = "edith.welcome.completed"
    static let skippedSignInKey = "edith.welcome.skippedSignIn"

    @Published var step: Step
    @Published private(set) var isPresented: Bool = false

    private let defaults: UserDefaults
    private var window: NSWindow?
    private var hostingView: FirstMouseHostingView<EdithWelcomeRootView>?

    init(defaults: UserDefaults = .standard, initialStep: Step? = nil) {
        self.defaults = defaults
        if let initialStep {
            self.step = initialStep
        } else {
            self.step = defaults.bool(forKey: Self.skippedSignInKey) ? .setup : .signIn
        }
        super.init()
    }

    var hasCompletedWelcome: Bool {
        get { defaults.bool(forKey: Self.completedKey) }
        set { defaults.set(newValue, forKey: Self.completedKey) }
    }

    var hasSkippedSignIn: Bool {
        get { defaults.bool(forKey: Self.skippedSignInKey) }
        set { defaults.set(newValue, forKey: Self.skippedSignInKey) }
    }

    var hasOpenWindowForTesting: Bool {
        window != nil
    }

    func shouldAutoShow(isSignedIn: Bool, ignoreTestEnvironment: Bool = false) -> Bool {
        if !ignoreTestEnvironment && AlertHUDController.isRunningUnderXCTest {
            return false
        }
        return !hasCompletedWelcome && !isSignedIn
    }

    func showIfNeeded(controller: DaemonController, isSignedIn: Bool) {
        guard shouldAutoShow(isSignedIn: isSignedIn) else { return }
        open(controller: controller, preferredStep: hasSkippedSignIn ? .setup : .signIn)
    }

    func open(controller: DaemonController, preferredStep: Step? = nil) {
        if let preferredStep {
            step = preferredStep
        } else if controller.overview?.daemon.companionLinked == true || hasSkippedSignIn {
            step = .setup
        } else {
            step = .signIn
        }
        isPresented = true

        if step == .setup && !AlertHUDController.isRunningUnderXCTest {
            controller.refreshRemoteStatus()
        }

        guard !AlertHUDController.isRunningUnderXCTest else { return }

        if let existing = window {
            hostingView?.rootView = EdithWelcomeRootView(controller: controller, welcome: self)
            syncAppearanceFromDefaults()
            NSApp.activate(ignoringOtherApps: true)
            existing.makeKeyAndOrderFront(nil)
            return
        }

        let win = NSWindow(
            contentRect: NSRect(origin: .zero, size: Self.defaultSize),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        win.title = "Welcome to Edith"
        win.titleVisibility = .hidden
        win.titlebarAppearsTransparent = true
        win.isMovableByWindowBackground = true
        win.isReleasedWhenClosed = false
        win.minSize = Self.defaultSize
        win.delegate = self

        let root = EdithWelcomeRootView(controller: controller, welcome: self)
        let host = FirstMouseHostingView(rootView: root)
        host.frame = NSRect(origin: .zero, size: Self.defaultSize)
        win.contentView = host

        self.window = win
        self.hostingView = host

        syncAppearanceFromDefaults()
        win.center()
        NSApp.activate(ignoringOtherApps: true)
        win.makeKeyAndOrderFront(nil)
    }

    func skipSignIn() {
        hasSkippedSignIn = true
        step = .setup
    }

    func handleSignedInTransition(isSignedIn: Bool) {
        if isSignedIn && step == .signIn {
            step = .setup
        }
    }

    func completeAndClose() {
        hasCompletedWelcome = true
        isPresented = false
        window?.close()
    }

    func close() {
        isPresented = false
        window?.close()
    }

    func applyAppearance(_ appearance: AppAppearance) {
        guard let window else { return }
        if window.appearance?.name != appearance.nsAppearance?.name {
            window.appearance = appearance.nsAppearance
            hostingView?.needsDisplay = true
            window.contentView?.needsDisplay = true
            window.invalidateShadow()
        }
    }

    private func syncAppearanceFromDefaults() {
        let raw = defaults.string(forKey: "edith.appearance") ?? AppAppearance.system.rawValue
        applyAppearance(AppAppearance(rawValue: raw) ?? .system)
    }

    nonisolated func windowWillClose(_ notification: Notification) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.hasCompletedWelcome = true
            self.isPresented = false
        }
    }
}

// MARK: - Root Container

struct EdithWelcomeRootView: View {
    @ObservedObject var controller: DaemonController
    @ObservedObject var welcome: EdithWelcomeWindowController
    @AppStorage("edith.appearance") private var appearanceRaw: String = AppAppearance.system.rawValue
    @Environment(\.edithRenderContext) private var renderContext

    private var appearance: AppAppearance {
        AppAppearance(rawValue: appearanceRaw) ?? .system
    }

    private var effectiveColorScheme: ColorScheme? {
        renderContext.appearance ?? appearance.colorScheme
    }

    private var effectiveNSAppearance: NSAppearance? {
        if let scheme = renderContext.appearance {
            return scheme == .dark ? NSAppearance(named: .darkAqua) : NSAppearance(named: .aqua)
        }
        return appearance.nsAppearance
    }

    var body: some View {
        Group {
            switch welcome.step {
            case .signIn:
                WelcomeSignInView(controller: controller, welcome: welcome)
            case .setup:
                WelcomeSetupView(controller: controller, welcome: welcome)
            }
        }
        .frame(
            minWidth: EdithWelcomeWindowController.defaultSize.width,
            minHeight: EdithWelcomeWindowController.defaultSize.height
        )
        .background(EdithBrand.canvas)
        .background {
            if !renderContext.frozen {
                WindowAppearanceSync(appearance: effectiveNSAppearance)
            }
        }
        .foregroundStyle(EdithBrand.ink)
        .preferredColorScheme(effectiveColorScheme)
        .onChange(of: controller.overview?.daemon.companionLinked) { _, linked in
            welcome.handleSignedInTransition(isSignedIn: linked == true)
        }
    }
}

// MARK: - Step 1: Calm Sign-in

struct WelcomeSignInView: View {
    @ObservedObject var controller: DaemonController
    @ObservedObject var welcome: EdithWelcomeWindowController
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.displayScale) private var scale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.edithRenderContext) private var renderContext

    @State private var showAdvanced: Bool = false

    private var pendingDeviceFlow: DeviceFlowInfo? {
        guard let flow = controller.overview?.deviceAuth, flow.status == "pending" else {
            return nil
        }
        return flow
    }

    var body: some View {
        let hairline = 1 / max(1, scale)

        ZStack {
            // Subtle top-center ambient glow kept strictly clear of top-left canvas corner.
            RadialGradient(
                colors: [
                    EdithBrand.accent.opacity(colorScheme == .dark ? 0.11 : 0.065),
                    EdithBrand.accent.opacity(0.0),
                ],
                center: UnitPoint(x: 0.5, y: 0.0),
                startRadius: 8,
                endRadius: 230
            )
            .allowsHitTesting(false)

            VStack(spacing: 0) {
                Spacer(minLength: 48)

                VStack(spacing: 0) {
                    // Centered Edith spiral monogram in crisp 56×56 continuous rounded tile
                    ZStack {
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .fill(EdithBrand.brandPlate)
                            .overlay(
                                RoundedRectangle(cornerRadius: 16, style: .continuous)
                                    .strokeBorder(EdithBrand.brandPlateBorder, lineWidth: hairline)
                            )
                            .shadow(
                                color: EdithBrand.accent.opacity(colorScheme == .dark ? 0.24 : 0.18),
                                radius: 18,
                                x: 0,
                                y: 6
                            )
                            .shadow(
                                color: Color.black.opacity(colorScheme == .dark ? 0.28 : 0.08),
                                radius: 4,
                                x: 0,
                                y: 2
                            )

                        EdithMarkShape()
                            .fill(EdithBrand.brandPlateInk, style: FillStyle(eoFill: true))
                            .frame(width: 30, height: 30)
                    }
                    .frame(width: 56, height: 56)
                    .padding(.bottom, 22)

                    Text("Welcome to Edith")
                        .font(.system(size: 24, weight: .semibold))
                        .foregroundStyle(EdithBrand.ink)
                        .multilineTextAlignment(.center)
                        .padding(.bottom, 8)

                    Text("One calm place for all your AI agents — personal and work.")
                        .font(.system(size: 13.5, weight: .regular))
                        .foregroundStyle(EdithBrand.muted)
                        .multilineTextAlignment(.center)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.bottom, 28)

                    if let flow = pendingDeviceFlow {
                        pendingCodeCard(flow: flow, hairline: hairline)
                            .frame(maxWidth: 356)
                            .padding(.bottom, 14)

                        Button("Skip for now") {
                            let anim = EdithTokens.Motion.resolve(
                                EdithTokens.Motion.transition,
                                reduceMotion: reduceMotion,
                                context: renderContext,
                                pointerOnly: true
                            )
                            withAnimation(anim) {
                                welcome.skipSignIn()
                            }
                        }
                        .buttonStyle(EdithQuietButtonStyle(size: .regular))
                        .fixedSize(horizontal: true, vertical: false)
                    } else {
                        VStack(spacing: 12) {
                            Button {
                                if let host = controller.signInHost {
                                    controller.startDeviceSignIn(host: host, connectAll: true)
                                }
                            } label: {
                                Text(controller.isBusy ? "Opening browser…" : "Sign in to Edith")
                                    .lineLimit(1)
                            }
                            .buttonStyle(EdithPrimaryButtonStyle(
                                size: .regular,
                                fullWidth: true,
                                isLoading: controller.isBusy,
                                loadingVariant: .drive
                            ))
                            .disabled(controller.isBusy || controller.signInHost == nil)

                            Button("Skip for now") {
                                let anim = EdithTokens.Motion.resolve(
                                    EdithTokens.Motion.transition,
                                    reduceMotion: reduceMotion,
                                    context: renderContext,
                                    pointerOnly: true
                                )
                                withAnimation(anim) {
                                    welcome.skipSignIn()
                                }
                            }
                            .buttonStyle(EdithQuietButtonStyle(size: .regular))
                            .fixedSize(horizontal: true, vertical: false)
                        }
                        .frame(maxWidth: 340)

                        if let signInErr = controller.signInError {
                            EdithNotice(
                                tone: .danger,
                                title: "Couldn’t start sign-in",
                                message: signInErr,
                                onDismiss: { controller.signInError = nil }
                            ) {
                                HStack {
                                    Spacer()
                                    Button("Retry") {
                                        if let host = controller.signInHost {
                                            controller.startDeviceSignIn(host: host, connectAll: true)
                                        }
                                    }
                                    .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                                    .disabled(controller.isBusy || controller.signInHost == nil)
                                }
                            }
                            .frame(maxWidth: 356)
                            .padding(.top, 14)
                        } else if controller.overview == nil && controller.hubBootPhase.isActive {
                            HStack(spacing: EdithTokens.Space.sm) {
                                EdithPixelLoader(variant: .dots, size: 12, label: "Starting Edith on this Mac")
                                Text("Starting Edith on this Mac…")
                                    .font(EdithTokens.Typography.metadata)
                                    .foregroundStyle(EdithBrand.muted)
                            }
                            .padding(.top, 16)
                        } else if case .failed(let reason) = controller.hubBootPhase, controller.overview == nil {
                            EdithNotice(
                                tone: .warning,
                                title: "Edith on this Mac isn’t running yet",
                                message: reason
                            ) {
                                HStack {
                                    Spacer()
                                    Button("Retry") {
                                        controller.probeAndStartIfNeeded(userInitiated: true)
                                    }
                                    .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                                }
                            }
                            .frame(maxWidth: 356)
                            .padding(.top, 16)
                        }
                    }
                }
                .frame(maxWidth: 420)

                Spacer(minLength: 32)

                // Quiet collapsed Advanced disclosure pinned neatly at bottom
                VStack(spacing: 10) {
                    Button {
                        let anim = EdithTokens.Motion.resolve(
                            EdithTokens.Motion.transition,
                            reduceMotion: reduceMotion,
                            context: renderContext,
                            pointerOnly: true
                        )
                        withAnimation(anim) {
                            showAdvanced.toggle()
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: showAdvanced ? "chevron.down" : "chevron.right")
                                .font(.system(size: 9, weight: .semibold))
                            Text("Advanced")
                                .font(EdithTokens.Typography.metadata)
                                .lineLimit(1)
                        }
                        .foregroundStyle(EdithBrand.muted)
                    }
                    .buttonStyle(EdithQuietButtonStyle(size: .compact))
                    .fixedSize(horizontal: true, vertical: false)
                    .accessibilityValue(showAdvanced ? "Expanded" : "Collapsed")

                    if showAdvanced {
                        EdithCard(fill: .surface, tone: .neutral, padding: 12, spacing: 8, radius: 12) {
                            HStack(spacing: EdithTokens.Space.xxs) {
                                HostPill(title: "Edith Cloud", selected: controller.selectedHostPreset == .cloud) {
                                    controller.selectedHostPreset = .cloud
                                }
                                HostPill(title: "Local dev", selected: controller.selectedHostPreset == .local) {
                                    controller.selectedHostPreset = .local
                                }
                                HostPill(title: "Custom", selected: controller.selectedHostPreset == .custom) {
                                    controller.selectedHostPreset = .custom
                                }
                            }
                            .padding(3)
                            .background(EdithBrand.sunken, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous)
                                    .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                            )
                            .disabled(controller.isBusy)

                            if controller.selectedHostPreset == .custom {
                                EdithTextField(placeholder: "https://your-server.example.com", text: $controller.customHost)
                                    .accessibilityLabel("Custom server URL")
                                    .autocorrectionDisabled()
                                    .disabled(controller.isBusy)

                                Text("Use an HTTPS address, or http://localhost for local development.")
                                    .font(EdithTokens.Typography.metadata)
                                    .foregroundStyle(EdithBrand.muted)
                                    .fixedSize(horizontal: false, vertical: true)

                                if !controller.customHost.isEmpty && controller.signInHost == nil {
                                    Text("Enter a clean server address without a path or credentials.")
                                        .font(EdithTokens.Typography.metadata)
                                        .foregroundStyle(EdithBrand.danger)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                        .frame(maxWidth: 360)
                    }
                }
                .padding(.bottom, 22)
            }
            .padding(.horizontal, 40)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func pendingCodeCard(flow: DeviceFlowInfo, hairline: CGFloat) -> some View {
        EdithCard(fill: .surface, tone: .accent, padding: 16, spacing: 12, radius: 14) {
            HStack(spacing: EdithTokens.Space.sm) {
                EdithPixelLoader(variant: .drive, size: 16, label: "Waiting for browser confirmation")
                Text("Confirm in your browser")
                    .font(EdithTokens.Typography.section)
                    .foregroundStyle(EdithBrand.ink)
                    .lineLimit(1)
                Spacer(minLength: EdithTokens.Space.xs)
                EdithPill("Waiting", tone: .accent, shape: .capsule)
            }

            Text("Check that this code matches the browser page to finish signing in.")
                .font(EdithTokens.Typography.metadata)
                .foregroundStyle(EdithBrand.muted)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: EdithTokens.Space.sm) {
                Text(flow.userCode)
                    .font(.system(size: 20, weight: .bold, design: .monospaced))
                    .tracking(1.5)
                    .foregroundStyle(EdithBrand.accentText)
                    .textSelection(.enabled)
                    .lineLimit(1)
                Spacer(minLength: EdithTokens.Space.xs)
                Button("Copy") {
                    controller.copyToPasteboard(flow.userCode)
                    controller.setActionFeedback("Code copied", tone: .neutral, ttl: 3)
                }
                .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
            )

            Button("Open browser") {
                controller.openExternalURL(flow.verificationUriComplete)
            }
            .buttonStyle(EdithPrimaryButtonStyle(fullWidth: true))
        }
    }
}

// MARK: - Step 2: Progressive 3-Part Setup

struct WelcomeSetupView: View {
    @ObservedObject var controller: DaemonController
    @ObservedObject var welcome: EdithWelcomeWindowController
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.displayScale) private var scale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.edithRenderContext) private var renderContext

    @State private var phoneExpanded: Bool
    @State private var showAllApps: Bool = false

    init(
        controller: DaemonController,
        welcome: EdithWelcomeWindowController,
        initialPhoneExpanded: Bool = true
    ) {
        self.controller = controller
        self.welcome = welcome
        self._phoneExpanded = State(initialValue: initialPhoneExpanded)
    }

    static func headlineParts(connectedCount: Int) -> (lead: String, detail: String) {
        if connectedCount == 0 {
            return (
                lead: "Connect your AI apps.",
                detail: "Personal assistants and coding tools, together."
            )
        }
        let noun = connectedCount == 1 ? "agent" : "agents"
        return (
            lead: "You’re set.",
            detail: "\(connectedCount) \(noun) ready."
        )
    }

    private var partitionedAgents: (personal: [WelcomeAgentItem], coding: [WelcomeAgentItem]) {
        WelcomeAgentItem.partitioned(from: controller.overview)
    }

    private var allAgents: [WelcomeAgentItem] {
        partitionedAgents.personal + partitionedAgents.coding
    }

    private var connectedCount: Int {
        allAgents.filter(\.connected).count
    }

    private var unconnectedInstalledCount: Int {
        allAgents.filter { $0.canConnectLocally && $0.installed && !$0.connected }.count
    }

    private func visibleRows(from bucket: [WelcomeAgentItem]) -> [WelcomeAgentItem] {
        if showAllApps { return bucket }
        let active = bucket.filter { $0.connected || $0.installed }
        if !active.isEmpty {
            return active
        }
        return Array(bucket.prefix(2))
    }

    private var hiddenAppsCount: Int {
        let visPersonal = visibleRows(from: partitionedAgents.personal).count
        let visCoding = visibleRows(from: partitionedAgents.coding).count
        return max(0, allAgents.count - (visPersonal + visCoding))
    }

    var body: some View {
        let hairline = 1 / max(1, scale)

        ZStack(alignment: .top) {
            RadialGradient(
                colors: [
                    EdithBrand.accent.opacity(colorScheme == .dark ? 0.09 : 0.05),
                    EdithBrand.accent.opacity(0.0),
                ],
                center: UnitPoint(x: 0.5, y: 0.0),
                startRadius: 8,
                endRadius: 230
            )
            .allowsHitTesting(false)

            VStack(spacing: 0) {
                if renderContext.frozen {
                    Color.clear
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .overlay(alignment: .topLeading) {
                            setupBodyContent(hairline: hairline)
                                .padding(.horizontal, 24)
                                .padding(.top, 14)
                                .padding(.bottom, 8)
                                .frame(maxWidth: .infinity, alignment: .topLeading)
                        }
                        .clipped()
                } else {
                    ScrollView(.vertical, showsIndicators: true) {
                        setupBodyContent(hairline: hairline)
                            .padding(.horizontal, 24)
                            .padding(.top, 18)
                            .padding(.bottom, 12)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }

                EdithHairline()

                footerBar
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func setupBodyContent(hairline: CGFloat) -> some View {
        let parts = Self.headlineParts(connectedCount: connectedCount)

        return VStack(alignment: .leading, spacing: 8) {
            // Top bar: brand + computer name + sign-in state
            HStack(spacing: EdithTokens.Space.sm) {
                ZStack {
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(EdithBrand.brandPlate)
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .strokeBorder(EdithBrand.brandPlateBorder, lineWidth: hairline)
                        )
                    EdithMarkShape()
                        .fill(EdithBrand.brandPlateInk, style: FillStyle(eoFill: true))
                        .frame(width: 12, height: 12)
                }
                .frame(width: 22, height: 22)

                Text("Edith")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(EdithBrand.ink)
                    .lineLimit(1)

                if let macName = controller.overview?.daemon.computerName?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !macName.isEmpty {
                    Text("· \(macName)")
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                Spacer(minLength: EdithTokens.Space.sm)

                if controller.overview?.daemon.companionLinked == true {
                    EdithPill("Signed in", tone: .success, shape: .capsule, showDot: true)
                } else {
                    Button("Sign in") {
                        let anim = EdithTokens.Motion.resolve(
                            EdithTokens.Motion.transition,
                            reduceMotion: reduceMotion,
                            context: renderContext,
                            pointerOnly: true
                        )
                        withAnimation(anim) {
                            welcome.step = .signIn
                        }
                    }
                    .buttonStyle(EdithQuietButtonStyle(size: .compact, active: true))
                    .fixedSize(horizontal: true, vertical: false)
                }
            }

            // Dynamic T3-style two-tone headline
            (
                Text(parts.lead)
                    .foregroundStyle(EdithBrand.ink)
                + Text(" " + parts.detail)
                    .foregroundStyle(EdithBrand.muted)
            )
            .font(.system(size: 18, weight: .semibold))
            .lineSpacing(2)
            .fixedSize(horizontal: false, vertical: true)

            if let feedback = controller.actionFeedback {
                let tone: EdithNotice<EmptyView>.Tone = switch feedback.tone {
                case .accent: .accent
                case .warning: .warning
                case .danger: .danger
                case .neutral: .neutral
                }
                EdithNotice(
                    tone: tone,
                    title: feedback.message,
                    onDismiss: { controller.dismissActionFeedback() }
                )
            }

            if let remoteErr = controller.remoteActionError {
                EdithNotice(
                    tone: .danger,
                    title: remoteErr.title,
                    message: remoteErr.message,
                    onDismiss: { controller.remoteActionError = nil }
                ) {
                    if remoteErr.action == .pair && controller.overview?.daemon.companionLinked == true {
                        HStack {
                            Spacer()
                            Button("Retry") {
                                controller.startRemotePairing()
                            }
                            .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                            .disabled(controller.isRemoteBusy)
                        }
                    }
                }
            }

            // Card 1 — Your AI apps & agents
            agentsCard(hairline: hairline)

            // Card 2 — Take Edith on your phone (progressive collapsible)
            phoneCard(hairline: hairline)

            // Card 3 — Spaces (1 calm compact row)
            spacesCard(hairline: hairline)
        }
    }

    private func agentsCard(hairline: CGFloat) -> some View {
        let personalRows = visibleRows(from: partitionedAgents.personal)
        let codingRows = visibleRows(from: partitionedAgents.coding)

        return VStack(alignment: .leading, spacing: 6) {
            EdithSectionHeader("Your AI apps & agents", systemImage: "sparkles") {
                if unconnectedInstalledCount > 0 {
                    Button {
                        controller.connectAllInstalled()
                    } label: {
                        HStack(spacing: EdithTokens.Space.xs) {
                            Text("Connect all")
                                .lineLimit(1)
                            EdithPill("\(unconnectedInstalledCount)", tone: .accent, shape: .chip, numeric: true)
                        }
                    }
                    .buttonStyle(EdithQuietButtonStyle(size: .compact, active: true, isLoading: controller.isBusy, loadingVariant: .dots))
                    .fixedSize(horizontal: true, vertical: false)
                    .disabled(controller.isBusy)
                }
            }

            if personalRows.isEmpty && codingRows.isEmpty {
                EdithEmptyState(
                    systemImage: "sparkles",
                    title: "Checking AI apps on this Mac",
                    description: "Install Claude, ChatGPT, Codex, Cursor, or T3 Code to connect them here."
                )
            } else {
                EdithCard(fill: .surface, tone: .neutral, padding: 0, spacing: 0, radius: 12) {
                    if !personalRows.isEmpty {
                        groupHeader(EdithAgentGroup.personal.title)
                        EdithHairline()
                        ForEach(Array(personalRows.enumerated()), id: \.element.id) { idx, item in
                            if idx > 0 {
                                EdithHairline()
                            }
                            agentRow(item)
                        }
                    }

                    if !codingRows.isEmpty {
                        if !personalRows.isEmpty {
                            EdithHairline()
                        }
                        groupHeader(EdithAgentGroup.coding.title)
                        EdithHairline()
                        ForEach(Array(codingRows.enumerated()), id: \.element.id) { idx, item in
                            if idx > 0 {
                                EdithHairline()
                            }
                            agentRow(item)
                        }
                    }

                    if hiddenAppsCount > 0 || showAllApps {
                        EdithHairline()
                        Button {
                            let anim = EdithTokens.Motion.resolve(
                                EdithTokens.Motion.transition,
                                reduceMotion: reduceMotion,
                                context: renderContext,
                                pointerOnly: true
                            )
                            withAnimation(anim) {
                                showAllApps.toggle()
                            }
                        } label: {
                            HStack(spacing: EdithTokens.Space.xs) {
                                Text(showAllApps ? "Show fewer apps" : "Show \(hiddenAppsCount) more supported \(hiddenAppsCount == 1 ? "app" : "apps")")
                                    .font(EdithTokens.Typography.metadata)
                                    .foregroundStyle(EdithBrand.muted)
                                    .lineLimit(1)
                                Spacer()
                                Image(systemName: showAllApps ? "chevron.up" : "chevron.down")
                                    .font(.system(size: 9, weight: .semibold))
                                    .foregroundStyle(EdithBrand.muted)
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 4)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    private func groupHeader(_ title: String) -> some View {
        HStack {
            Text(title)
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(EdithBrand.muted)
                .lineLimit(1)
            Spacer()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 3)
        .background(EdithBrand.raised)
    }

    private func agentRow(_ item: WelcomeAgentItem) -> some View {
        let isBusy = controller.busyHarnesses.contains(item.harness)

        return HStack(spacing: 10) {
            ProviderLogoMark(
                harness: item.harness,
                label: item.label,
                size: 24,
                isLive: false,
                isMuted: !item.installed && !item.connected,
                fallbackSymbol: item.iconSymbol
            )

            VStack(alignment: .leading, spacing: 0.5) {
                Text(item.label)
                    .font(EdithTokens.Typography.bodyMedium)
                    .foregroundStyle(EdithBrand.ink)
                    .lineLimit(1)
                Text(item.statusLine)
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(item.connected ? EdithBrand.accentText : EdithBrand.muted)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if item.connected {
                EdithPill("Ready", tone: .success, shape: .capsule, systemImage: "checkmark")
                    .fixedSize(horizontal: true, vertical: false)
            } else if item.installed {
                Button("Connect") {
                    controller.connectAgent(item.harness)
                }
                .buttonStyle(EdithSecondaryButtonStyle(size: .compact, isLoading: isBusy, loadingVariant: .dots))
                .fixedSize(horizontal: true, vertical: false)
                .disabled(isBusy)
            } else {
                Button("Connect") {
                    controller.connectAgent(item.harness)
                }
                .buttonStyle(EdithQuietButtonStyle(size: .compact, isLoading: isBusy, loadingVariant: .dots))
                .fixedSize(horizontal: true, vertical: false)
                .disabled(isBusy)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 3.5)
    }

    private func phoneCard(hairline: CGFloat) -> some View {
        let devices = controller.remoteStatus?.devices ?? []
        let connectedPhones = devices.filter(\.connected).count
        let offer = controller.remoteStatus?.activeOffer
        let pending = controller.remoteStatus?.pendingDevice

        return EdithCard(fill: .surface, tone: pending != nil ? .accent : .neutral, padding: 0, spacing: 0, radius: 12) {
            Button {
                let anim = EdithTokens.Motion.resolve(
                    EdithTokens.Motion.transition,
                    reduceMotion: reduceMotion,
                    context: renderContext,
                    pointerOnly: true
                )
                withAnimation(anim) {
                    phoneExpanded.toggle()
                }
            } label: {
                HStack(spacing: 10) {
                    ZStack {
                        RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                            .fill(connectedPhones > 0 ? EdithBrand.accentTint : EdithBrand.raised)
                            .overlay(
                                RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                                    .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                            )
                        Image(systemName: "iphone")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(connectedPhones > 0 ? EdithBrand.accentText : EdithBrand.ink)
                    }
                    .frame(width: 26, height: 26)

                    VStack(alignment: .leading, spacing: 1) {
                        Text("Take Edith on your phone")
                            .font(EdithTokens.Typography.bodyMedium)
                            .foregroundStyle(EdithBrand.ink)
                            .lineLimit(1)
                        Text(
                            connectedPhones > 0
                                ? "\(connectedPhones) \(connectedPhones == 1 ? "device" : "devices") connected"
                                : "Approve requests and check in from anywhere"
                        )
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)
                        .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    if connectedPhones > 0 {
                        EdithPill("Connected", tone: .success, shape: .capsule, showDot: true)
                    } else {
                        EdithPill("Optional", tone: .neutral, shape: .chip)
                    }

                    Image(systemName: phoneExpanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(EdithBrand.muted)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(phoneExpanded ? "Expanded" : "Collapsed")

            if phoneExpanded {
                EdithHairline()

                let isSignedIn = controller.overview?.daemon.companionLinked == true
                if !isSignedIn {
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Sign in first to connect your phone")
                                .font(EdithTokens.Typography.bodyMedium)
                                .foregroundStyle(EdithBrand.ink)
                            Text("Once signed in, scan a QR code from this Mac to pair your iPhone.")
                                .font(EdithTokens.Typography.metadata)
                                .foregroundStyle(EdithBrand.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer(minLength: 8)
                        Button("Sign in to connect your phone") {
                            let anim = EdithTokens.Motion.resolve(
                                EdithTokens.Motion.transition,
                                reduceMotion: reduceMotion,
                                context: renderContext,
                                pointerOnly: true
                            )
                            withAnimation(anim) {
                                welcome.step = .signIn
                            }
                        }
                        .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                        .fixedSize(horizontal: true, vertical: false)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                } else if let pending {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 10) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("\(pending.label) wants to connect")
                                    .font(EdithTokens.Typography.bodyMedium)
                                    .foregroundStyle(EdithBrand.ink)
                                Text("Confirm pairing to approve requests from this device.")
                                    .font(EdithTokens.Typography.metadata)
                                    .foregroundStyle(EdithBrand.muted)
                            }
                            Spacer(minLength: 8)
                            Button("Cancel") {
                                controller.cancelRemotePairing()
                            }
                            .buttonStyle(EdithQuietButtonStyle(size: .compact))
                            .fixedSize(horizontal: true, vertical: false)
                            .disabled(controller.isRemoteBusy)

                            Button(controller.isRemoteBusy ? "Confirming…" : "Confirm pairing") {
                                controller.confirmRemotePairing()
                            }
                            .buttonStyle(EdithPrimaryButtonStyle(size: .compact, isLoading: controller.isRemoteBusy, loadingVariant: .drive))
                            .fixedSize(horizontal: true, vertical: false)
                            .disabled(controller.isRemoteBusy)
                        }

                        if let pairErr = controller.pendingPairPermissions.error {
                            EdithNotice(tone: .danger, title: pairErr)
                        }
                    }
                    .padding(10)
                } else {
                    HStack(alignment: .center, spacing: 14) {
                        VStack(alignment: .leading, spacing: 5) {
                            numberedStep(1, "Open Edith on your iPhone and sign in")
                            numberedStep(2, "Scan this QR code to connect this Mac")

                            HStack(spacing: 8) {
                                if let offer {
                                    Text(offer.pairingCode)
                                        .font(EdithTokens.Typography.codeMedium)
                                        .foregroundStyle(EdithBrand.ink)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 4)
                                        .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                                .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                                        )

                                    Button("Copy") {
                                        controller.copyToPasteboard(offer.pairingCode)
                                        controller.setActionFeedback("Code copied", tone: .neutral, ttl: 3)
                                    }
                                    .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                                    .fixedSize(horizontal: true, vertical: false)
                                } else {
                                    Button {
                                        controller.startRemotePairing()
                                    } label: {
                                        HStack(spacing: 4) {
                                            if !controller.isRemoteBusy {
                                                Image(systemName: "qrcode")
                                                    .font(.system(size: 10.5, weight: .medium))
                                            }
                                            Text(controller.isRemoteBusy ? "Preparing QR…" : "Show QR code")
                                                .lineLimit(1)
                                        }
                                    }
                                    .buttonStyle(EdithSecondaryButtonStyle(size: .compact, isLoading: controller.isRemoteBusy, loadingVariant: .dots))
                                    .fixedSize(horizontal: true, vertical: false)
                                    .disabled(controller.isRemoteBusy)
                                }
                            }
                            .padding(.top, 2)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)

                        if let offer {
                            PairingQRCodeView(payload: offer.pairingCode, size: 108)
                        } else {
                            Button {
                                controller.startRemotePairing()
                            } label: {
                                VStack(spacing: 5) {
                                    Image(systemName: "qrcode")
                                        .font(.system(size: 24, weight: .regular))
                                        .foregroundStyle(EdithBrand.muted)
                                    Text("Show QR")
                                        .font(EdithTokens.Typography.compact)
                                        .foregroundStyle(EdithBrand.muted)
                                        .lineLimit(1)
                                }
                                .frame(width: 96, height: 96)
                                .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .strokeBorder(EdithBrand.hairlineStrong, style: StrokeStyle(lineWidth: hairline, dash: [4, 3]))
                                )
                            }
                            .buttonStyle(.plain)
                            .disabled(controller.isRemoteBusy)
                            .help("Show QR code to connect your iPhone")
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                }
            }
        }
    }

    private func numberedStep(_ number: Int, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Text("\(number)")
                .font(.system(size: 10, weight: .semibold).monospacedDigit())
                .foregroundStyle(EdithBrand.accentText)
                .frame(width: 17, height: 17)
                .background(EdithBrand.accentTint, in: Circle())
            Text(text)
                .font(EdithTokens.Typography.body)
                .foregroundStyle(EdithBrand.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func spacesCard(hairline: CGFloat) -> some View {
        EdithCard(fill: .surface, tone: .neutral, padding: 8, spacing: 0, radius: 12) {
            HStack(spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                        .fill(EdithBrand.accentTint)
                        .overlay(
                            RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                                .strokeBorder(EdithBrand.accent.opacity(0.24), lineWidth: hairline)
                        )
                    Image(systemName: "square.stack.3d.up")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(EdithBrand.accentText)
                }
                .frame(width: 24, height: 24)

                VStack(alignment: .leading, spacing: 0.5) {
                    Text("Spaces")
                        .font(EdithTokens.Typography.bodyMedium)
                        .foregroundStyle(EdithBrand.ink)
                        .lineLimit(1)
                    Text("Work and Personal stay cleanly separated.")
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 6) {
                    EdithPill("Work", tone: .accent, shape: .capsule)
                    EdithPill("Personal", tone: .neutral, shape: .capsule)
                }
                .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 4)
        }
    }

    private var footerBar: some View {
        HStack(spacing: EdithTokens.Space.sm) {
            Text("Edith stays ready in your menu bar")
                .font(EdithTokens.Typography.metadata)
                .foregroundStyle(EdithBrand.muted)
                .lineLimit(1)

            Spacer(minLength: EdithTokens.Space.sm)

            Button("Start using Edith") {
                welcome.completeAndClose()
            }
            .buttonStyle(EdithPrimaryButtonStyle(size: .regular))
            .fixedSize(horizontal: true, vertical: false)
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 10)
        .background(EdithBrand.surface)
    }
}
