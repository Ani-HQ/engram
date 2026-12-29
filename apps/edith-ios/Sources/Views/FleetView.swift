import SwiftUI

struct FleetView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var relay: EdithRelaySession
    @EnvironmentObject private var notifications: NotificationManager
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var scanningQR = false
    @State private var signingIn = false
    @State private var settings = false
    @State private var spawning = false
    @State private var showingCloudHosts = false
    @State private var handoffSessionTarget: LiveSession?
    @State private var selectedID: String?
    @State private var confirmingApproval = false
    @State private var showBackgroundBots = false
    @State private var showSuperAgent = false
    @State private var superAgentStartVoice = false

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
                        Notice(
                            text: error,
                            icon: "circle-alert",
                            tone: model.refreshErrorTone,
                            actionTitle: "Retry",
                            isActionLoading: model.refreshing
                        ) {
                            Task { await model.refresh() }
                        }
                        .padding(.horizontal, DS.s5)
                    }

                    if model.refreshing && !model.hasLoadedRequests && model.refreshError == nil {
                        InlineLoader("Checking for requests…")
                            .padding(.horizontal, DS.s5)
                    }

                    if !model.activeHandoffs.isEmpty {
                        VStack(spacing: DS.s2) {
                            ForEach(model.activeHandoffs) { handoff in
                                ActiveHandoffBanner(handoff: handoff)
                            }
                        }
                        .padding(.horizontal, DS.s5)
                    }

                    let isSignedInUnpaired = model.activeHost == nil && model.gateway?.workspaceName != nil

                    if model.actionableCount > 0 {
                        attention
                            .padding(.horizontal, DS.s5)
                    }

                    if !relay.liveFeed.isEmpty {
                        liveFeedCard
                            .padding(.horizontal, DS.s5)
                    }

                    if model.hosts.count > 1 {
                        hostSwitcher
                    }

                    if let host = model.activeHost {
                        sessions(host)
                    } else if isSignedInUnpaired {
                        if !model.passiveRequests.isEmpty || !model.awaitingConfirmationRequests.isEmpty || model.isPartialInbox {
                            otherRequests
                                .padding(.horizontal, DS.s5)
                        }
                        signedInUnpairedSection
                            .padding(.horizontal, DS.s5)
                    } else {
                        onboarding
                            .padding(.horizontal, DS.s5)
                    }

                    if !isSignedInUnpaired && (!model.passiveRequests.isEmpty || !model.awaitingConfirmationRequests.isEmpty || model.isPartialInbox) {
                        otherRequests
                            .padding(.horizontal, DS.s5)
                    }
                }
                .padding(.top, DS.s2)
                .padding(.bottom, 132)
                .edithContentWidth(DS.maxContentWidth + DS.s10)
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                Color.clear
                    .frame(height: 1)
                    .background {
                        Theme.paper.opacity(0.96)
                            .ignoresSafeArea(edges: .top)
                    }
            }
            .background(Theme.paper)
            .foregroundStyle(Theme.ink)
            .toolbar(.hidden, for: .navigationBar)
            .refreshable {
                await model.refresh()
                await model.refreshCapabilities()
                if model.hosts.count >= 2 || !model.cloudHosts.isEmpty {
                    await model.refreshHandoffs()
                }
            }
            .task(id: model.gateway?.workspaceID) {
                if model.gateway?.workspaceID != nil {
                    await model.refreshHandoffs()
                }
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
            .sheet(isPresented: $showingCloudHosts) { CloudHostSheet() }
            .sheet(item: $handoffSessionTarget) { target in
                HandoffSheet(session: target)
            }
            .sheet(isPresented: $spawning, onDismiss: {
                if let destination = model.spawner.consumeDestination() { model.path.append(destination) }
            }) {
                SpawnSessionSheet(spawner: model.spawner)
            }
        }
        .overlay(alignment: .bottom) {
            let workingCount = relay.sessions.filter { $0.status == "Running" || $0.effectiveActivity?.isWorking == true }.count
            let waitingCount = relay.sessions.reduce(0) { $0 + $1.gates.filter { !$0.submitted && $0.expiresAt > .now }.count }
            if model.path.isEmpty {
                EdithSuperAgentOrb(
                    workingCount: workingCount,
                    waitingCount: waitingCount,
                    onTap: {
                        superAgentStartVoice = false
                        showSuperAgent = true
                    },
                    onLongPressVoice: {
                        superAgentStartVoice = true
                        showSuperAgent = true
                    }
                )
                .padding(.bottom, DS.s4)
            }
        }
        .fullScreenCover(isPresented: $showSuperAgent) {
            EdithSuperAgentOverlay(
                startListeningImmediately: superAgentStartVoice,
                onOpenSession: { session in
                    model.path.append(.session(session.id, session.epoch))
                },
                onDismiss: {
                    showSuperAgent = false
                }
            )
        }
        .onChange(of: notifications.authorizationStatus) { model.syncNotifications() }
        .alert("Check your session", isPresented: Binding(get: { model.problem != nil },
                                                         set: { if !$0 { model.problem = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(model.problem ?? "") }
        .sheet(item: $model.approval) { approval in
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: DS.s4) {
                        SurfaceCard(padding: DS.s4) {
                            VStack(alignment: .leading, spacing: DS.s4) {
                                Text("Approve this request?")
                                    .font(Theme.sectionTitle)
                                    .foregroundStyle(Theme.ink)
                                CodeBlock(
                                    text: approval.detail,
                                    label: "operation",
                                    copyable: true,
                                    inset: true,
                                    wrap: true
                                )
                                if let error = approval.error {
                                    Notice(text: error, icon: "circle-alert", tone: .danger)
                                }
                                ApprovalActionPair(
                                    denyTitle: "Cancel",
                                    approveTitle: "Approve once",
                                    approveDisabled: false,
                                    loadingSide: confirmingApproval ? .approve : nil,
                                    onDeny: {
                                        if model.approval?.id == approval.id { model.approval = nil }
                                    },
                                    onApprove: {
                                        guard !confirmingApproval else { return }
                                        let approvalID = approval.id
                                        confirmingApproval = true
                                        Task {
                                            let error = await approval.confirm()
                                            confirmingApproval = false
                                            guard model.approval?.id == approvalID else { return }
                                            if let error {
                                                model.approval?.error = error
                                            } else {
                                                model.approval = nil
                                            }
                                        }
                                    }
                                )
                                .disabled(confirmingApproval)
                            }
                        }
                    }
                    .padding(.horizontal, DS.s5)
                    .padding(.vertical, DS.s4)
                    .edithContentWidth()
                }
                .background(Theme.paper.ignoresSafeArea())
                .navigationTitle("Confirm approval")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") {
                            if model.approval?.id == approval.id { model.approval = nil }
                        }
                        .disabled(confirmingApproval)
                    }
                }
            }
            .tint(Theme.accent)
            .interactiveDismissDisabled(confirmingApproval)
        }
    }

    // MARK: - Top Header

    private var header: some View {
        HStack(spacing: DS.s2) {
            Image("engram-mark")
                .resizable()
                .scaledToFit()
                .frame(width: 32, height: 32)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 0) {
                Text("edith")
                    .font(Theme.screenTitle)
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                    .layoutPriority(1)
                    .accessibilityAddTraits(.isHeader)
                if let workspaceName = model.gateway?.workspaceName, !workspaceName.isEmpty {
                    Text(workspaceName)
                        .font(Theme.micro)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                }
            }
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
                Text("Follow, review and steer from your phone.")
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
                Text("On your Mac: Edith menu bar › Remote devices › + Pair")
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
                        HStack(spacing: DS.s2) {
                            IconTile("terminal", size: DS.markSM, tone: .accent, iconSize: DS.iconSM)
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

    private var signedInUnpairedSection: some View {
        VStack(alignment: .leading, spacing: DS.s3) {
            SectionHeader("Live sessions", uppercase: true)
                .padding(.horizontal, DS.s1)

            SurfaceCard(padding: DS.s4) {
                VStack(alignment: .leading, spacing: DS.s3) {
                    Text("Pair a Mac to view live sessions and respond directly.")
                        .font(Theme.secondary)
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)

                    Button {
                        scanningQR = true
                    } label: {
                        HStack(spacing: DS.s2) {
                            Glyph("link", size: DS.iconMD)
                            Text("Pair a Mac")
                        }
                    }
                    .buttonStyle(PrimaryAction())

                    HStack(alignment: .top, spacing: DS.s2) {
                        Glyph("lock", size: DS.iconSM)
                            .foregroundStyle(Theme.muted)
                            .padding(.top, 2)
                        Text("On your Mac: Edith menu bar › Remote devices › + Pair")
                            .font(Theme.meta)
                            .foregroundStyle(Theme.muted)
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }

            NavigationLink(value: Destination.example) {
                GroupedListCard {
                    HStack(spacing: DS.s3) {
                        IconTile("terminal", size: DS.markSM, tone: .neutral, iconSize: DS.iconSM)
                        Text("Example session")
                            .font(Theme.rowTitle)
                            .foregroundStyle(Theme.ink)
                        Spacer(minLength: DS.s2)
                        StatusPill(label: "Preview", tone: .neutral, dot: false, compact: true)
                        Glyph("chevron-right", size: DS.iconSM)
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, DS.s4)
                    .padding(.vertical, DS.s3)
                    .frame(minHeight: DS.minTap + 6)
                    .contentShape(Rectangle())
                }
            }
            .buttonStyle(TactilePressStyle(cornerRadius: DS.rPanel))
        }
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
                StatusPill(
                    label: "\(model.actionableCount)\(model.moreRequests ? "+" : "") to review",
                    tone: .accent,
                    pulsing: false,
                    compact: true
                )
            }
            .padding(.horizontal, DS.s4)
            .padding(.vertical, DS.s3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                // Explicit Rectangle avoids iOS 26 concentric corner rounding inside GroupedListCard,
                // keeping top corners flush with the outer card clip and bottom corners sharp on the divider.
                Rectangle().fill(Theme.accentTint)
            }

            InsetDivider(color: Theme.accent.opacity(0.18))

            ForEach(Array(previewItems.enumerated()), id: \.element.id) { index, item in
                if index > 0 {
                    InsetDivider(inset: DS.s4 + DS.markMD + DS.s3)
                }
                switch item {
                case .gate(let gateItem):
                    let segments = [gateItem.session.displayTitle, gateItem.gate.shortRepoName].compactMap { $0 }
                    NavigationLink(value: Destination.session(gateItem.session.id, gateItem.session.epoch)) {
                        AttentionRow(
                            headline: gateItem.gate.displayHeadline,
                            metadata: segments.joined(separator: " · "),
                            metadataSegments: segments,
                            isCommand: gateItem.gate.bodyIsCode,
                            actionable: true,
                            brand: gateItem.session.displayTitle
                        )
                        .padding(.horizontal, DS.s4)
                    }
                    .buttonStyle(TactilePressStyle(cornerRadius: 0))
                case .request(let request):
                    NavigationLink(value: Destination.request(request.id)) {
                        AttentionRow(
                            headline: request.displayHeadline,
                            metadata: request.metadataLine,
                            metadataSegments: request.rowMetadataSegments(),
                            kindLabel: request.kindBadgeLabel,
                            isCommand: request.isCommandHeadline,
                            actionable: true,
                            brand: request.product
                        )
                        .padding(.horizontal, DS.s4)
                    }
                    .buttonStyle(TactilePressStyle(cornerRadius: 0))
                }
            }

            if model.actionableCount > 3 || model.moreRequests || model.moreReported {
                InsetDivider(color: Theme.lineSoft)
                NavigationLink(value: Destination.inbox(.actionable)) {
                    HStack(spacing: DS.s2) {
                        Text(model.actionableCount > 3
                            ? "View all \(model.actionableCount)\(model.moreRequests ? "+" : "") requests"
                            : "View all requests")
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
        let otherCount = model.passiveRequests.count + model.awaitingConfirmationRequests.count
        let title = otherCount > 0 ? "Other requests" : "All requests"
        let subtitle: String = {
            if otherCount == 0 && model.moreRequests { return "Showing latest 200 requests" }
            if otherCount == 0 && model.moreReported { return "Older open tasks were not checked." }
            if !model.awaitingConfirmationRequests.isEmpty && model.passiveRequests.isEmpty {
                return "Awaiting confirmation"
            }
            if !model.awaitingConfirmationRequests.isEmpty {
                return "Read-only, awaiting or agent-reported"
            }
            return "Read-only or agent-reported"
        }()
        let pillLabel = otherCount > 0 ? "\(otherCount)\(model.moreRequests ? "+" : "")" : "View"

        return GroupedListCard(
            background: Theme.surface,
            borderColor: Theme.line,
            cornerRadius: DS.rPanel
        ) {
            NavigationLink(value: Destination.inbox(.all)) {
                HStack(spacing: DS.s3) {
                    IconTile("inbox", size: 36, tone: .neutral, iconSize: DS.iconMD)

                    VStack(alignment: .leading, spacing: DS.s0_5) {
                        Text(title)
                            .font(Theme.rowTitle)
                            .foregroundStyle(Theme.ink)
                        Text(subtitle)
                            .font(Theme.meta)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }

                    Spacer(minLength: DS.s2)

                    StatusPill(
                        label: pillLabel,
                        tone: .neutral,
                        dot: false,
                        compact: true
                    )
                    Glyph("chevron-right", size: DS.iconSM)
                        .foregroundStyle(Theme.muted)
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

    static func isBackgroundBot(_ session: LiveSession) -> Bool {
        session.tier == "ObservedHook"
            && session.gates.isEmpty
            && session.displayTitle.localizedCaseInsensitiveContains("grok")
    }

    static func sortSessions(_ sessions: [LiveSession]) -> [LiveSession] {
        sessions.enumerated().sorted { lhs, rhs in
            func rank(_ session: LiveSession) -> Int {
                if !session.gates.isEmpty || session.statusTone == .warning || session.statusTone == .danger {
                    return 0
                }
                if session.tier == "LivePty" { return 1 }
                if session.tier == "NativeRpc" { return 2 }
                if isBackgroundBot(session) { return 4 }
                return 3
            }
            let lr = rank(lhs.element), rr = rank(rhs.element)
            return lr != rr ? lr < rr : lhs.offset < rhs.offset
        }.map(\.element)
    }

    private var sortedSessions: [LiveSession] {
        Self.sortSessions(relay.sessions)
    }

    private var primarySessions: [LiveSession] {
        sortedSessions.filter { !Self.isBackgroundBot($0) }
    }

    private var backgroundBotSessions: [LiveSession] {
        sortedSessions.filter { Self.isBackgroundBot($0) }
    }

    private func sessionRowSubtitle(_ session: LiveSession) -> String {
        if let repo = session.repo?.trimmingCharacters(in: .whitespacesAndNewlines), !repo.isEmpty {
            return "\(repo) · \(session.tierName)"
        }
        return session.tierName
    }

    @ViewBuilder
    private func sessionListRow(_ session: LiveSession) -> some View {
        let tone = session.statusTone
        let isObserved = session.tier == "ObservedHook"
        let trimmedRepo = session.repo?.trimmingCharacters(in: .whitespacesAndNewlines)
        let repoLabel = (trimmedRepo?.isEmpty == false) ? trimmedRepo : nil
        NavigationLink(value: Destination.session(session.id, session.epoch)) {
            HStack(alignment: .center, spacing: DS.s3) {
                BrandMark(
                    name: session.displayTitle,
                    size: DS.markLG,
                    fallbackGlyph: isObserved ? "eye" : "terminal"
                )
                VStack(alignment: .leading, spacing: DS.s1) {
                    HStack(alignment: .center, spacing: DS.s2) {
                        Text(session.displayTitle)
                            .font(Theme.rowTitle)
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .layoutPriority(1)
                        Spacer(minLength: DS.s1)
                        if !dynamicTypeSize.isAccessibilitySize {
                            StatusPill(
                                label: session.statusText,
                                tone: tone,
                                pulsing: tone == .accent,
                                compact: true
                            )
                            .fixedSize(horizontal: true, vertical: false)
                        }
                    }
                    HStack(spacing: DS.s1) {
                        Glyph(isObserved ? "eye" : "terminal", size: 11)
                            .foregroundStyle(Theme.muted)
                        if let repoLabel {
                            Text(repoLabel)
                                .font(Theme.meta)
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                                .truncationMode(.tail)
                            Text("·")
                                .font(Theme.meta)
                                .foregroundStyle(Theme.muted)
                                .fixedSize()
                        }
                        Text(session.tierName)
                            .font(Theme.meta)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    if dynamicTypeSize.isAccessibilitySize {
                        StatusPill(
                            label: session.statusText,
                            tone: tone,
                            pulsing: tone == .accent,
                            compact: true
                        )
                    }
                    if let act = session.effectiveActivity, act.isWorking {
                        HStack(spacing: DS.s1) {
                            EdithPixelLoader(
                                variant: act.phase == "running_tool" ? .orbit : .dots,
                                size: .sm,
                                tint: Theme.accent
                            )
                            Text(act.displayLabel)
                                .font(Theme.micro.weight(.medium))
                                .foregroundStyle(Theme.accent)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    } else if let latest = session.effectiveActivity?.latestFeed, !latest.isEmpty {
                        Text(latest)
                            .font(Theme.micro)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Glyph("chevron-right", size: DS.iconSM)
                    .foregroundStyle(Theme.muted)
            }
            .padding(.horizontal, DS.s4)
            .padding(.vertical, DS.s3)
            .frame(maxWidth: .infinity, minHeight: 68, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(TactilePressStyle(cornerRadius: 0))
        .contextMenu {
            if model.hosts.count >= 2 {
                Button {
                    handoffSessionTarget = session
                } label: {
                    Label("Hand off", systemImage: "arrow.left.arrow.right")
                }
            }
        }
    }

    @ViewBuilder
    private func sessions(_ host: HostBinding) -> some View {
        VStack(alignment: .leading, spacing: DS.s3) {
            VStack(alignment: .leading, spacing: DS.s0_5) {
                SectionHeader("Sessions", count: relay.sessions.isEmpty ? nil : relay.sessions.count) {
                    HStack(spacing: DS.s2) {
                        if model.hosts.count >= 2,
                           let target = steerable.first(where: { $0.id == selectedID }) ?? primarySessions.first ?? sortedSessions.first {
                            Button {
                                handoffSessionTarget = target
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "arrow.left.arrow.right")
                                        .font(.system(size: 11, weight: .semibold))
                                    if !dynamicTypeSize.isAccessibilitySize {
                                        Text("Hand off")
                                            .fixedSize()
                                    }
                                }
                            }
                            .buttonStyle(QuietAction(foreground: Theme.accent))
                            .accessibilityLabel("Hand off session")
                        }
                        if relay.canSpawn {
                            Button { spawning = true } label: {
                                HStack(spacing: DS.s1) {
                                    Glyph("plus", size: DS.iconSM)
                                    if !dynamicTypeSize.isAccessibilitySize {
                                        Text("New session")
                                            .fixedSize()
                                    }
                                }
                            }
                            .buttonStyle(QuietAction())
                            .padding(.trailing, -DS.s3)
                            .accessibilityLabel("New session")
                        }
                    }
                }
                HStack(alignment: .center, spacing: DS.s2) {
                    VStack(alignment: .leading, spacing: DS.s0_5) {
                        HStack(spacing: DS.s2) {
                            Text(host.hostID)
                                .font(Theme.secondary)
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .textSelection(.enabled)
                            if let kind = relay.hostCatalog?.hostKind {
                                StatusPill(
                                    label: kind.label,
                                    tone: kind == .cloud ? .accent : .neutral,
                                    icon: kind.glyph,
                                    dot: false,
                                    compact: true
                                )
                                .fixedSize(horizontal: true, vertical: false)
                            }
                        }
                        if let caption = relay.hostCatalog?.metadataCaption {
                            Text(caption)
                                .font(Theme.micro.monospacedDigit())
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: DS.s2)
                    if model.hosts.count == 1 {
                        addHostMenu(compact: true)
                    }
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
                if !primarySessions.isEmpty {
                    GroupedListCard(
                        background: Theme.surface,
                        borderColor: Theme.line,
                        cornerRadius: DS.rPanel
                    ) {
                        ForEach(Array(primarySessions.enumerated()), id: \.element.id) { index, session in
                            if index > 0 {
                                InsetDivider(inset: DS.s4 + DS.markLG + DS.s3)
                            }
                            sessionListRow(session)
                        }
                    }
                }

                if !backgroundBotSessions.isEmpty {
                    GroupedListCard(
                        background: Theme.surface,
                        borderColor: Theme.line,
                        cornerRadius: DS.rPanel
                    ) {
                        Button {
                            withAnimation(DS.springContent) { showBackgroundBots.toggle() }
                        } label: {
                            HStack(spacing: DS.s3) {
                                IconTile("cpu", size: 32, tone: .neutral, iconSize: DS.iconSM)
                                Text("Background bots (\(backgroundBotSessions.count))")
                                    .font(Theme.rowTitle)
                                    .foregroundStyle(Theme.muted)
                                Spacer(minLength: DS.s2)
                                Glyph(showBackgroundBots ? "chevron-down" : "chevron-right", size: DS.iconSM)
                                    .foregroundStyle(Theme.muted)
                            }
                            .padding(.horizontal, DS.s4)
                            .padding(.vertical, DS.s3)
                            .frame(maxWidth: .infinity, minHeight: DS.minTap, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(TactilePressStyle(cornerRadius: 0))

                        if showBackgroundBots {
                            ForEach(Array(backgroundBotSessions.enumerated()), id: \.element.id) { _, session in
                                InsetDivider(inset: DS.s4 + DS.markLG + DS.s3)
                                sessionListRow(session)
                            }
                        }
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
    private func emptySessionsCard(_ host: HostBinding) -> some View {
        switch relay.state {
        case .connected:
            if !relay.hasCompletedDiscovery {
                SurfaceCard(background: Theme.surface, borderColor: Theme.line, cornerRadius: DS.rPanel, padding: DS.s5) {
                    InlineLoader("Checking sessions on your Mac…", variant: .orbit)
                        .padding(.vertical, DS.s1)
                }
            } else if relay.canSpawn {
                EmptyStateCard(
                    glyph: "terminal",
                    title: "No sessions yet",
                    message: "Start one here or on your Mac.",
                    actionTitle: "New session",
                    action: { spawning = true }
                )
            } else {
                EmptyStateCard(
                    glyph: "terminal",
                    title: "No sessions yet",
                    message: "To start one here, enable Start sessions on your Mac."
                )
            }
        case .connecting:
            SurfaceCard(background: Theme.surface, borderColor: Theme.line, cornerRadius: DS.rPanel, padding: DS.s5) {
                InlineLoader("Waiting for your Mac…", variant: .orbit)
                    .padding(.vertical, DS.s1)
            }
        case .retrying:
            EmptyStateCard(
                glyph: "link",
                title: "Trying to reconnect",
                message: "Keep your Mac online and confirm this phone in Edith.",
                actionTitle: "Reconnect",
                action: { model.select(host) },
                isLoading: true
            )
        case .unavailable:
            EmptyStateCard(
                glyph: "circle-alert",
                title: "Relay unavailable",
                message: "Check relay settings in Edith on your Mac."
            )
        case .denied:
            reconnectStateCard(
                glyph: "lock",
                title: "Access denied",
                message: "Check sign-in and devices in Settings.",
                host: host
            )
        case .offline:
            reconnectStateCard(
                glyph: "link",
                title: "Disconnected from your Mac",
                message: "Reconnect to resume sessions and approvals.",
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
                    IconTile(glyph, size: 40, tone: .neutral, iconSize: DS.iconMD)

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

    // MARK: - Host Switcher

    private var hostSwitcher: some View {
        HStack(spacing: DS.s2) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: DS.s2) {
                    ForEach(model.hosts) { host in
                        let isActive = host.id == model.activeHost?.id
                        let kind = HostKindInference.kind(
                            for: host,
                            activeHost: model.activeHost,
                            catalog: relay.hostCatalog,
                            cloudHosts: model.cloudHosts
                        )
                        Button {
                            if !isActive { model.select(host) }
                        } label: {
                            HStack(spacing: 5) {
                                HostKindIcon(
                                    kind: kind,
                                    size: 12,
                                    color: isActive ? Theme.accent : Theme.muted
                                )
                                Text(host.hostID)
                                    .font(Theme.meta.weight(isActive ? .semibold : .medium))
                                    .foregroundStyle(isActive ? Theme.accent : Theme.ink)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                            .padding(.horizontal, DS.s3)
                            .padding(.vertical, 8)
                            .background(
                                isActive ? Theme.accentTint : Theme.surface,
                                in: Capsule()
                            )
                            .overlay {
                                Capsule()
                                    .strokeBorder(
                                        isActive ? Theme.accent.opacity(0.38) : Theme.line,
                                        lineWidth: DS.hairline
                                    )
                            }
                            .frame(minHeight: DS.minTap)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(TactilePressStyle(pressedBackground: Color.clear, cornerRadius: DS.rPill, scale: 0.97))
                        .accessibilityLabel("Switch to \(host.hostID)")
                        .accessibilityAddTraits(isActive ? .isSelected : [])
                    }
                }
            }

            addHostMenu(compact: false)
                .fixedSize(horizontal: true, vertical: false)
        }
        .padding(.horizontal, DS.s5)
    }

    private func addHostMenu(compact: Bool) -> some View {
        Menu {
            Button {
                scanningQR = true
            } label: {
                Label("Pair Mac / Linux", systemImage: "qrcode.viewfinder")
            }
            Button {
                showingCloudHosts = true
            } label: {
                Label("Cloud computer", systemImage: "cloud")
            }
        } label: {
            HStack(spacing: 5) {
                Glyph("plus", size: 11)
                    .foregroundStyle(Theme.accent)
                Text(compact ? "Host" : "Host")
                    .font(Theme.meta.weight(.semibold))
                    .foregroundStyle(Theme.accent)
                    .lineLimit(1)
            }
            .padding(.horizontal, compact ? DS.s2 + 2 : DS.s3)
            .padding(.vertical, compact ? 5 : 8)
            .background(Theme.surface, in: Capsule())
            .overlay {
                Capsule().strokeBorder(Theme.line, lineWidth: DS.hairline)
            }
            .frame(minHeight: DS.minTap)
            .contentShape(Rectangle())
        }
        .accessibilityLabel("Add host")
    }

    // MARK: - Live Feed Card

    private static func stripInlineMarkdown(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while s.hasPrefix("#") || s.hasPrefix(">") {
            s = String(s.dropFirst()).trimmingCharacters(in: .whitespaces)
        }
        s = s.replacingOccurrences(of: "**", with: "")
            .replacingOccurrences(of: "__", with: "")
            .replacingOccurrences(of: "`", with: "")
        return s.replacingOccurrences(
            of: #"\[([^\]]+)\]\([^)]+\)"#,
            with: "$1",
            options: .regularExpression
        )
    }

    private static func compactAge(timestampMS: Int64) -> String {
        let nowMS = Int64(Date().timeIntervalSince1970 * 1000)
        let deltaSec = max(0, (nowMS - timestampMS) / 1000)
        if deltaSec < 15 { return "Now" }
        if deltaSec < 60 { return "\(deltaSec)s" }
        let mins = deltaSec / 60
        if mins < 60 { return "\(mins)m" }
        let hrs = mins / 60
        return "\(hrs)h"
    }

    private var liveFeedCard: some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            SectionHeader("Live feed", count: min(3, relay.liveFeed.count))
            GroupedListCard {
                ForEach(Array(relay.liveFeed.prefix(3).enumerated()), id: \.element.id) { idx, ev in
                    if idx > 0 { InsetDivider(inset: DS.s4) }
                    NavigationLink(value: Destination.session(ev.sessionID, ev.sessionEpoch)) {
                        HStack(spacing: DS.s2) {
                            Circle()
                                .fill(ev.phase == "waiting" ? Theme.warning : Theme.accent)
                                .frame(width: 7, height: 7)
                            Text(ev.sessionLabel)
                                .font(Theme.micro.weight(.semibold))
                                .foregroundStyle(Theme.ink)
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                            Text(Self.stripInlineMarkdown(ev.text))
                                .font(Theme.micro)
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                                .truncationMode(.tail)
                            Spacer(minLength: 0)
                            Text(Self.compactAge(timestampMS: ev.timestampMS))
                                .font(Theme.micro)
                                .foregroundStyle(Theme.muted)
                                .monospacedDigit()
                                .fixedSize(horizontal: true, vertical: false)
                            Glyph("chevron-right", size: 12)
                                .foregroundStyle(Theme.muted)
                        }
                        .padding(.horizontal, DS.s4)
                        .padding(.vertical, DS.s2)
                        .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(TactilePressStyle(cornerRadius: 0))
                }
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
                    Picker("Target session", selection: Binding(
                        get: { target.id },
                        set: { selectedID = $0 }
                    )) {
                        ForEach(steerable) { session in
                            Text(session.displayTitle).tag(session.id)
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
                        Glyph("chevron-down", size: 12)
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, DS.s3)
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
            let draftKey = model.composerDraftKey(sessionID: target.id, epoch: target.epoch)
            SteerBar(
                title: "Send instructions",
                enabled: true,
                externalDraft: Binding(
                    get: { model.composerDraft(for: draftKey) },
                    set: { model.setComposerDraft($0, for: draftKey) }
                )
            ) { message in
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
                        Text("Live sessions show the options your agent provides.")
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
