import SwiftUI

struct FleetView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var relay: EdithRelaySession
    @EnvironmentObject private var notifications: NotificationManager
    @State private var scanningQR = false
    @State private var signingIn = false
    @State private var settings = false
    @State private var spawning = false
    @State private var selectedID: String?

    private var steerable: [LiveSession] {
        relay.sessions.filter { relay.permits(.steer(""), in: $0) }
    }

    var body: some View {
        NavigationStack(path: $model.path) {
            ScrollView {
                VStack(alignment: .leading, spacing: DS.s6) {
                    header
                        .padding(.horizontal, DS.s5)

                    if let error = model.refreshError {
                        Notice(text: error, icon: "circle-alert", tone: .danger, actionTitle: "Retry") {
                            Task { await model.refresh() }
                        }
                        .padding(.horizontal, DS.s5)
                    }

                    if model.refreshing && model.requests.isEmpty && model.refreshError == nil {
                        InlineLoader("Checking for requests…")
                            .padding(.horizontal, DS.s5)
                    }

                    if model.actionableCount > 0 {
                        attention
                            .padding(.horizontal, DS.s5)
                    }

                    if let host = model.activeHost {
                        sessions(host)
                    } else {
                        onboarding
                            .padding(.horizontal, DS.s5)
                    }

                    if !model.passiveRequests.isEmpty {
                        otherRequests
                            .padding(.horizontal, DS.s5)
                    }
                }
                .padding(.top, DS.s2)
                .padding(.bottom, DS.s8)
                .edithContentWidth(DS.maxContentWidth + DS.s10)
            }
            .background(Theme.paper)
            .foregroundStyle(Theme.ink)
            .toolbar(.hidden, for: .navigationBar)
            .refreshable {
                await model.refresh()
                await model.refreshCapabilities()
            }
            .navigationDestination(for: Destination.self) { destination in
                switch destination {
                case .request(let id): AttentionDetailView(id: id)
                case .session(let id, let epoch): SessionDetailView(id: id, epoch: epoch)
                case .inbox(let filter): AttentionInboxView(initialFilter: filter)
                case .example: ExampleView()
                }
            }
            .sheet(isPresented: $scanningQR) { QRPairFlowSheet() }
            .sheet(isPresented: $signingIn) { SignInSheetView() }
            .sheet(isPresented: $settings) { SettingsView() }
            .sheet(isPresented: $spawning, onDismiss: {
                if let destination = model.spawner.consumeDestination() { model.path.append(destination) }
            }) {
                SpawnSessionSheet(spawner: model.spawner)
            }
        }
        .onChange(of: notifications.authorizationStatus) { model.syncNotifications() }
        .alert("Check your session", isPresented: Binding(get: { model.problem != nil },
                                                         set: { if !$0 { model.problem = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(model.problem ?? "") }
        .alert(item: $model.approval) { approval in
            Alert(title: Text("Approve this request?"), message: Text(approval.detail),
                  primaryButton: .default(Text("Approve once")) { Task { await approval.confirm() } },
                  secondaryButton: .cancel())
        }
    }

    // MARK: - Top Header

    private var header: some View {
        HStack(spacing: DS.s2 + 2) {
            Image("engram-mark")
                .resizable()
                .scaledToFit()
                .frame(width: 32, height: 32)
                .accessibilityHidden(true)
            Text("edith")
                .font(Theme.screenTitle)
                .foregroundStyle(Theme.ink)
                .lineLimit(1)
                .layoutPriority(1)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: DS.s2)
            ConnectionPill(state: relay.state, paired: model.activeHost != nil)
            Button { settings = true } label: {
                Glyph("settings-2", size: DS.iconLG)
                    .foregroundStyle(Theme.ink)
                    .frame(width: DS.minTap, height: DS.minTap)
                    .contentShape(Rectangle())
            }
            .buttonStyle(TactilePressStyle(pressedBackground: Theme.hoverBg, cornerRadius: DS.rControl))
            .accessibilityLabel("Settings")
        }
    }

    // MARK: - Onboarding

    private var onboarding: some View {
        VStack(alignment: .leading, spacing: DS.s5) {
            VStack(alignment: .leading, spacing: DS.s3) {
                Text("Connect your Mac")
                    .font(Theme.display)
                    .foregroundStyle(Theme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Text("Follow live sessions, review requests and steer from your phone.")
                    .font(Theme.body)
                    .foregroundStyle(Theme.muted)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
            }

            VStack(spacing: DS.s2) {
                Button {
                    scanningQR = true
                } label: {
                    HStack(spacing: DS.s2) {
                        if model.gateway?.workspaceName == nil {
                            Image(systemName: "qrcode.viewfinder")
                                .font(.body.weight(.semibold))
                            Text("Scan QR from Mac")
                        } else {
                            Glyph("link", size: DS.iconMD)
                            Text("Pair a Mac")
                        }
                    }
                }
                .buttonStyle(PrimaryAction())

                if model.gateway?.workspaceName == nil {
                    Button("Or sign in with email") { signingIn = true }
                        .buttonStyle(QuietAction())
                        .frame(maxWidth: .infinity)
                }
            }

            HStack(alignment: .top, spacing: DS.s2) {
                Glyph("lock", size: DS.iconSM)
                    .foregroundStyle(Theme.muted)
                    .padding(.top, 2)
                Text("Open Edith in your Mac menu bar and choose Pair Phone to show a QR code.")
                    .font(Theme.meta)
                    .foregroundStyle(Theme.muted)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            NavigationLink(value: Destination.example) {
                SurfaceCard(
                    background: Theme.surface,
                    borderColor: Theme.line,
                    cornerRadius: DS.rPanel,
                    padding: DS.s4
                ) {
                    VStack(alignment: .leading, spacing: DS.s3) {
                        HStack(spacing: DS.s2 + 2) {
                            ZStack {
                                RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                                    .fill(Theme.accentTint)
                                    .frame(width: DS.markSM, height: DS.markSM)
                                    .overlay {
                                        RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                                            .strokeBorder(Theme.accent.opacity(0.24), lineWidth: DS.hairline)
                                    }
                                Glyph("terminal", size: DS.iconSM)
                                    .foregroundStyle(Theme.accent)
                            }
                            .accessibilityHidden(true)
                            Text("Example session")
                                .font(Theme.cardTitle)
                                .foregroundStyle(Theme.ink)
                            Spacer(minLength: DS.s2)
                            StatusPill(label: "Preview", tone: .neutral, dot: false, compact: true)
                            Glyph("chevron-right", size: DS.iconSM)
                                .foregroundStyle(Theme.muted)
                        }
                        CodeBlock(
                            text: ExampleTranscript.snippet,
                            label: "swift test",
                            inset: true
                        )
                    }
                }
            }
            .buttonStyle(TactilePressStyle(cornerRadius: DS.rPanel))
            .padding(.top, DS.s2)
        }
        .padding(.top, DS.s4)
    }

    // MARK: - Needs Attention Hero

    private enum PreviewItem: Identifiable {
        case gate(LiveGateItem)
        case request(AttentionRequest)

        var id: String {
            switch self {
            case .gate(let item): "gate:\(item.id)"
            case .request(let request): "req:\(request.id)"
            }
        }
    }

    private var previewItems: [PreviewItem] {
        let combined = model.liveGates.map(PreviewItem.gate) + model.actionableRequests.map(PreviewItem.request)
        return Array(combined.prefix(3))
    }

    private var attention: some View {
        GroupedListCard(
            background: Theme.surface,
            borderColor: Theme.accent.opacity(0.28),
            cornerRadius: DS.rPanel
        ) {
            HStack(spacing: DS.s2) {
                Glyph("inbox", size: DS.iconMD)
                    .foregroundStyle(Theme.accent)
                Text("Needs attention")
                    .font(Theme.cardTitle)
                    .foregroundStyle(Theme.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: DS.s2)
                HStack(spacing: 5) {
                    StatusDot(
                        color: Theme.accent,
                        size: 6,
                        pulsing: model.refreshError == nil
                    )
                    Text("\(model.actionableCount) live")
                        .font(Theme.micro.monospacedDigit())
                        .lineLimit(1)
                }
                .foregroundStyle(Theme.accent)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(Theme.surface, in: Capsule())
                .overlay {
                    Capsule()
                        .strokeBorder(Theme.accent.opacity(0.28), lineWidth: DS.hairline)
                }
                .accessibilityElement(children: .combine)
            }
            .padding(.horizontal, DS.s4)
            .padding(.vertical, DS.s3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.accentTint)

            InsetDivider(color: Theme.accent.opacity(0.18))

            ForEach(Array(previewItems.enumerated()), id: \.element.id) { index, item in
                if index > 0 {
                    InsetDivider(inset: DS.s4 + DS.markMD + DS.s3)
                }
                switch item {
                case .gate(let gateItem):
                    NavigationLink(value: Destination.session(gateItem.session.id, gateItem.session.epoch)) {
                        AttentionRow(
                            headline: gateItem.gate.parsedSummary.body,
                            metadata: [gateItem.session.displayTitle, gateItem.gate.shortRepoName].compactMap { $0 }.joined(separator: " · "),
                            isCommand: gateItem.gate.bodyIsCode,
                            actionable: true,
                            brand: gateItem.session.displayTitle
                        )
                        .padding(.horizontal, DS.s4)
                        .padding(.vertical, DS.s1)
                    }
                    .buttonStyle(TactilePressStyle(cornerRadius: 0))
                case .request(let request):
                    NavigationLink(value: Destination.request(request.id)) {
                        AttentionRow(
                            headline: request.displayHeadline,
                            metadata: request.metadataLine,
                            isCommand: request.isCommandHeadline,
                            actionable: true,
                            brand: request.product
                        )
                        .padding(.horizontal, DS.s4)
                        .padding(.vertical, DS.s1)
                    }
                    .buttonStyle(TactilePressStyle(cornerRadius: 0))
                }
            }

            if model.actionableCount > 3 {
                InsetDivider(color: Theme.lineSoft)
                NavigationLink(value: Destination.inbox(.actionable)) {
                    HStack(spacing: DS.s2) {
                        Text("View all \(model.actionableCount) live requests")
                            .font(Theme.secondary.weight(.semibold))
                            .foregroundStyle(Theme.accent)
                        Spacer(minLength: DS.s2)
                        Glyph("chevron-right", size: DS.iconSM)
                            .foregroundStyle(Theme.accent)
                    }
                    .padding(.horizontal, DS.s4)
                    .frame(maxWidth: .infinity, minHeight: DS.minTap, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(TactilePressStyle(cornerRadius: 0))
            }
        }
    }

    // MARK: - Other Requests

    private var otherRequests: some View {
        GroupedListCard(
            background: Theme.surface,
            borderColor: Theme.line,
            cornerRadius: DS.rPanel
        ) {
            NavigationLink(value: Destination.inbox(.all)) {
                HStack(spacing: DS.s3) {
                    ZStack {
                        RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                            .fill(Theme.sunken)
                            .frame(width: 36, height: 36)
                            .overlay {
                                RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                                    .strokeBorder(Theme.line, lineWidth: DS.hairline)
                            }
                        Glyph("inbox", size: DS.iconMD)
                            .foregroundStyle(Theme.muted)
                    }
                    .accessibilityHidden(true)

                    VStack(alignment: .leading, spacing: DS.s0_5) {
                        Text("Other requests")
                            .font(Theme.rowTitle)
                            .foregroundStyle(Theme.ink)
                        Text("\(model.passiveRequests.count) read-only or agent-reported")
                            .font(Theme.meta)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }

                    Spacer(minLength: DS.s2)

                    StatusPill(
                        label: "\(model.passiveRequests.count)",
                        tone: .neutral,
                        dot: false,
                        compact: true
                    )
                    Glyph("chevron-right", size: DS.iconSM)
                        .foregroundStyle(Theme.muted.opacity(0.75))
                }
                .padding(.horizontal, DS.s4)
                .padding(.vertical, DS.s3)
                .frame(maxWidth: .infinity, minHeight: 62, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(TactilePressStyle(cornerRadius: 0))
        }
    }

    // MARK: - Sessions

    private func sessionTone(_ session: LiveSession) -> StatusTone {
        if !session.gates.filter({ !$0.submitted && $0.expiresAt > .now }).isEmpty ||
            session.statusText.localizedCaseInsensitiveContains("wait") ||
            session.statusText.localizedCaseInsensitiveContains("needs") {
            return .warning
        }
        if session.statusText == "Running" {
            return .accent
        }
        return .neutral
    }

    private var sortedSessions: [LiveSession] {
        relay.sessions.enumerated().sorted { lhs, rhs in
            func rank(_ session: LiveSession) -> Int {
                switch sessionTone(session) {
                case .warning: 0
                case .accent: 1
                default: 2
                }
            }
            let lr = rank(lhs.element), rr = rank(rhs.element)
            return lr != rr ? lr < rr : lhs.offset < rhs.offset
        }.map(\.element)
    }

    @ViewBuilder
    private func sessions(_ host: HostBinding) -> some View {
        VStack(alignment: .leading, spacing: DS.s3) {
            VStack(alignment: .leading, spacing: DS.s0_5) {
                SectionHeader("Sessions", count: relay.sessions.isEmpty ? nil : relay.sessions.count) {
                    if relay.canSpawn {
                        Button { spawning = true } label: {
                            ViewThatFits(in: .horizontal) {
                                HStack(spacing: DS.s1) {
                                    Glyph("plus", size: DS.iconSM)
                                    Text("New session")
                                }
                                Glyph("plus", size: DS.iconMD)
                            }
                        }
                        .buttonStyle(QuietAction())
                        .padding(.trailing, -DS.s3)
                        .accessibilityLabel("New session")
                    }
                }
                HStack(spacing: DS.s2) {
                    Text(relay.sessions.isEmpty ? host.hostID : "\(host.hostID) · \(relay.sessions.count) live")
                        .font(Theme.secondary)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)
                    Spacer(minLength: DS.s2)
                    if relay.state == .connected || relay.state == .retrying {
                        Button("Disconnect") { relay.disconnect() }
                            .buttonStyle(QuietAction(foreground: Theme.muted))
                            .padding(.trailing, -DS.s3)
                    }
                }
            }

            if relay.sessions.isEmpty {
                emptySessionsCard(host)
            } else {
                GroupedListCard(
                    background: Theme.surface,
                    borderColor: Theme.line,
                    cornerRadius: DS.rPanel
                ) {
                    ForEach(Array(sortedSessions.enumerated()), id: \.element.id) { index, session in
                        let tone = sessionTone(session)
                        let isObserved = session.tier == "ObservedHook"
                        if index > 0 {
                            InsetDivider(inset: DS.s4 + DS.markLG + DS.s3)
                        }
                        NavigationLink(value: Destination.session(session.id, session.epoch)) {
                            HStack(spacing: DS.s3) {
                                BrandMark(
                                    name: session.displayTitle,
                                    size: DS.markLG,
                                    fallbackGlyph: isObserved ? "eye" : "terminal"
                                )
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(session.displayTitle)
                                        .font(Theme.rowTitle)
                                        .foregroundStyle(Theme.ink)
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                    HStack(spacing: DS.s1) {
                                        Glyph(isObserved ? "eye" : "terminal", size: 11)
                                            .foregroundStyle(Theme.muted)
                                        Text(session.tierName)
                                            .font(Theme.meta)
                                            .foregroundStyle(Theme.muted)
                                            .lineLimit(1)
                                    }
                                }
                                Spacer(minLength: DS.s2)
                                sessionStatusView(text: session.statusText, tone: tone)
                                Glyph("chevron-right", size: DS.iconSM)
                                    .foregroundStyle(Theme.muted.opacity(0.75))
                            }
                            .padding(.horizontal, DS.s4)
                            .padding(.vertical, DS.s3)
                            .frame(maxWidth: .infinity, minHeight: 68, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(TactilePressStyle(cornerRadius: 0))
                    }
                }
            }
        }
        .padding(.horizontal, DS.s5)

        if !relay.sessions.isEmpty,
           let target = steerable.first(where: { $0.id == selectedID }) ?? steerable.first {
            quickSteer(target)
        }
    }

    @ViewBuilder
    private func sessionStatusView(text: String, tone: StatusTone) -> some View {
        switch tone {
        case .warning:
            StatusPill(label: text, tone: .warning, compact: true)
        case .accent:
            StatusPill(label: text, tone: .success, pulsing: true, compact: true)
        default:
            HStack(spacing: 5) {
                StatusDot(color: Theme.muted, size: 6)
                Text(text)
                    .font(Theme.meta)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
            }
        }
    }

    @ViewBuilder
    private func emptySessionsCard(_ host: HostBinding) -> some View {
        switch relay.state {
        case .connected:
            if relay.canSpawn {
                EmptyStateCard(
                    glyph: "terminal",
                    title: "No sessions yet",
                    message: "Start an agent on your Mac or create a session from this iPhone.",
                    actionTitle: "New session",
                    action: { spawning = true }
                )
            } else {
                EmptyStateCard(
                    glyph: "terminal",
                    title: "No sessions yet",
                    message: "The relay is connected. Sessions appear here when your Mac sends activity. To start sessions from this iPhone, enable Start sessions in the Edith menu bar on your Mac."
                )
            }
        case .connecting:
            SurfaceCard(background: Theme.surface, borderColor: Theme.line, cornerRadius: DS.rPanel, padding: DS.s5) {
                InlineLoader("Waiting for your Mac…")
                    .padding(.vertical, DS.s1)
            }
        case .retrying:
            reconnectStateCard(
                glyph: "link",
                title: "Trying to reconnect",
                message: "Confirm this phone in the Edith menu bar and keep your Mac online.",
                host: host
            )
        case .unavailable:
            EmptyStateCard(
                glyph: "circle-alert",
                title: "Relay unavailable",
                message: "Your Mac didn’t provide a relay address. Check its pairing settings."
            )
        case .denied:
            reconnectStateCard(
                glyph: "lock",
                title: "Access denied",
                message: "Check your sign-in and paired devices in Settings.",
                host: host
            )
        case .offline:
            reconnectStateCard(
                glyph: "link",
                title: "Disconnected from your Mac",
                message: "Reconnect to resume following live sessions and approvals.",
                host: host
            )
        }
    }

    private func reconnectStateCard(
        glyph: String,
        title: String,
        message: String,
        host: HostBinding
    ) -> some View {
        SurfaceCard(background: Theme.surface, borderColor: Theme.line, cornerRadius: DS.rPanel, padding: DS.s5) {
            VStack(alignment: .leading, spacing: DS.s4) {
                HStack(alignment: .top, spacing: DS.s3) {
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

                    VStack(alignment: .leading, spacing: DS.s1) {
                        Text(title)
                            .font(Theme.cardTitle)
                            .foregroundStyle(Theme.ink)
                        Text(message)
                            .font(Theme.secondary)
                            .foregroundStyle(Theme.muted)
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }

                Button("Reconnect") { model.select(host) }
                    .buttonStyle(SecondaryAction())
            }
        }
    }

    // MARK: - Quick Steer

    private func quickSteer(_ target: LiveSession) -> some View {
        VStack(alignment: .leading, spacing: DS.s1) {
            HStack(spacing: DS.s2) {
                Text("Quick steer")
                    .font(Theme.cardTitle)
                    .foregroundStyle(Theme.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: DS.s2)
                Menu {
                    ForEach(steerable) { session in
                        Button {
                            selectedID = session.id
                        } label: {
                            Label(session.displayTitle, systemImage: session.id == target.id ? "checkmark" : "terminal")
                        }
                    }
                } label: {
                    HStack(spacing: DS.s2) {
                        BrandMark(name: target.displayTitle, size: 22)
                        Text(target.displayTitle)
                            .font(Theme.secondary.weight(.medium))
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Glyph("chevron-right", size: 12)
                            .foregroundStyle(Theme.muted)
                            .rotationEffect(.degrees(90))
                    }
                    .padding(.horizontal, DS.s2 + 2)
                    .frame(minHeight: DS.minTap)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                            .strokeBorder(Theme.line, lineWidth: DS.hairline)
                    }
                    .contentShape(Rectangle())
                }
                .accessibilityLabel("Target session: \(target.displayTitle)")
            }
            .padding(.horizontal, DS.s5)

            // SteerBar supplies 16pt horizontal padding; 4pt aligns it cleanly to DS.s5 (20pt).
            SteerBar(title: "Send instructions", enabled: true) { message in
                await model.send(.steer(message), to: target)
            }
            .id(Destination.session(target.id, target.epoch))
            .padding(.horizontal, DS.s1)
        }
    }
}

// MARK: - Example Preview

private enum ExampleTranscript {
    static let snippet = """
    $ swift test
    Building for debugging…
    12 tests passed
    """
}

private struct ExampleView: View {
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DS.s5) {
                StatusPill(
                    label: "Read-only example · No Mac connected",
                    tone: .neutral,
                    icon: "eye",
                    compact: false
                )

                CodeBlock(
                    text: ExampleTranscript.snippet,
                    label: "swift test",
                    copyable: true
                )

                SurfaceCard(
                    background: Theme.surface,
                    borderColor: Theme.line,
                    cornerRadius: DS.rPanel,
                    padding: DS.s4
                ) {
                    VStack(alignment: .leading, spacing: DS.s3) {
                        SectionHeader("Sample permission request")
                        Text("Run the full test suite in the release configuration?")
                            .font(Theme.body)
                            .foregroundStyle(Theme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        CodeBlock(
                            text: "swift test -c release",
                            label: "shell",
                            copyable: true,
                            inset: true
                        )
                        Text("In a live session, review the command and choose one of the options your agent provides.")
                            .font(Theme.secondary)
                            .foregroundStyle(Theme.muted)
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .padding(DS.s5)
            .edithContentWidth()
        }
        .background(Theme.paper)
        .foregroundStyle(Theme.ink)
        .navigationTitle("Example session")
        .navigationBarTitleDisplayMode(.inline)
    }
}
