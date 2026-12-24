import SwiftUI

struct FleetView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var relay: EdithRelaySession
    @EnvironmentObject private var notifications: NotificationManager
    @State private var scanningQR = false
    @State private var signingIn = false
    @State private var settings = false
    @State private var selectedID: String?

    private var steerable: [LiveSession] {
        relay.sessions.filter { relay.permits(.steer(""), in: $0) }
    }

    var body: some View {
        NavigationStack(path: $model.path) {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    header
                    if let error = model.refreshError {
                        Notice(text: error, actionTitle: "Retry") { Task { await model.refresh() } }
                    }
                    if model.actionableCount > 0 { attention }
                    if let host = model.activeHost {
                        sessions(host)
                    } else {
                        onboarding
                    }
                    if !model.passiveRequests.isEmpty { otherRequests }
                    if model.refreshing && model.requests.isEmpty && model.refreshError == nil {
                        InlineLoader("Checking for requests…")
                    }
                }
                .padding(.horizontal, 20).padding(.vertical, 12)
                .frame(maxWidth: 720, alignment: .leading).frame(maxWidth: .infinity)
            }
            .background(Theme.paper)
            .foregroundStyle(Theme.ink)
            .toolbar(.hidden, for: .navigationBar)
            .refreshable { await model.refresh() }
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

    private var header: some View {
        HStack(spacing: 10) {
            Image("engram-mark").resizable().frame(width: 34, height: 34).accessibilityHidden(true)
            Text("edith").font(.title2.bold()).accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            ConnectionPill(state: relay.state, paired: model.activeHost != nil)
            Button { settings = true } label: {
                Glyph("settings-2", size: 22).frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain).accessibilityLabel("Settings")
        }
    }

    private var onboarding: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Connect your Mac").font(.largeTitle.bold())
                .fixedSize(horizontal: false, vertical: true)
            Text("Follow live sessions, review requests and send instructions from your phone.")
                .foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
            Button {
                scanningQR = true
            } label: {
                if model.gateway?.workspaceName == nil {
                    HStack {
                        Image(systemName: "qrcode.viewfinder")
                        Text("Scan QR from Mac")
                    }
                } else {
                    HStack { Glyph("link"); Text("Pair a Mac") }
                }
            }
            .buttonStyle(PrimaryAction()).padding(.top, 8)
            if model.gateway?.workspaceName == nil {
                Button("Or sign in with email") { signingIn = true }
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.accent)
                    .frame(maxWidth: .infinity, minHeight: 44)
            }
            HStack(alignment: .top, spacing: 8) {
                Glyph("lock", size: 16)
                Text("Open Edith in your Mac menu bar and choose Pair Phone to show a QR code.")
                    .fixedSize(horizontal: false, vertical: true)
            }
            .font(.footnote).foregroundStyle(Theme.muted)
            NavigationLink(value: Destination.example) {
                VStack(alignment: .leading, spacing: 16) {
                    HStack {
                        Glyph("terminal").foregroundStyle(Theme.success)
                        Text("Example session").font(.headline)
                        Spacer()
                        Glyph("chevron-right", size: 18).foregroundStyle(Theme.muted)
                    }
                    ExampleTerminal()
                    Text("Explore a sample review").font(.subheadline.weight(.medium)).foregroundStyle(Theme.success)
                }
                .panel()
            }
            .buttonStyle(.plain).padding(.top, 20)
        }
        .padding(.top, 24)
    }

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
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Glyph("inbox")
                Text("Needs attention").font(.headline)
                Spacer()
                Text("\(model.actionableCount)")
                    .font(.caption.weight(.semibold))
                    .monospacedDigit()
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Theme.accent.opacity(0.16), in: Capsule())
            }
            .foregroundStyle(Theme.success)
            .padding(.bottom, 4)

            ForEach(Array(previewItems.enumerated()), id: \.element.id) { index, item in
                if index > 0 { Divider().overlay(Theme.line) }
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
                    }
                    .buttonStyle(.plain)
                case .request(let request):
                    NavigationLink(value: Destination.request(request.id)) {
                        AttentionRow(
                            headline: request.displayHeadline,
                            metadata: request.metadataLine,
                            isCommand: request.isCommandHeadline,
                            actionable: true,
                            brand: request.product
                        )
                    }
                    .buttonStyle(.plain)
                }
            }

            if model.actionableCount > 3 {
                Divider().overlay(Theme.line)
                NavigationLink(value: Destination.inbox(.actionable)) {
                    HStack {
                        Text("View all \(model.actionableCount) live requests")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Theme.accent)
                        Spacer()
                        Glyph("chevron-right", size: 16).foregroundStyle(Theme.accent)
                    }
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .panel(Theme.accent.opacity(0.07))
    }

    private var otherRequests: some View {
        NavigationLink(value: Destination.inbox(.all)) {
            HStack(spacing: 12) {
                Glyph("inbox", size: 18).foregroundStyle(Theme.muted)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Other requests")
                        .font(.headline)
                        .foregroundStyle(Theme.ink)
                    Text("\(model.passiveRequests.count) read-only or agent-reported")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
                Spacer()
                Text("\(model.passiveRequests.count)")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.muted)
                    .monospacedDigit()
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Theme.sunken, in: Capsule())
                Glyph("chevron-right", size: 16).foregroundStyle(Theme.muted)
            }
            .panel()
        }
        .buttonStyle(.plain)
    }

    private func sessionDotColor(_ session: LiveSession) -> Color {
        if !session.gates.filter({ !$0.submitted && $0.expiresAt > .now }).isEmpty ||
            session.statusText.localizedCaseInsensitiveContains("wait") ||
            session.statusText.localizedCaseInsensitiveContains("needs") {
            return Theme.warning
        }
        if session.statusText == "Running" {
            return Theme.accent
        }
        return Theme.muted
    }

    private var sortedSessions: [LiveSession] {
        relay.sessions.enumerated().sorted { lhs, rhs in
            func rank(_ session: LiveSession) -> Int {
                switch sessionDotColor(session) {
                case Theme.warning: 0
                case Theme.accent: 1
                default: 2
                }
            }
            let lr = rank(lhs.element), rr = rank(rhs.element)
            return lr != rr ? lr < rr : lhs.offset < rhs.offset
        }.map(\.element)
    }

    @ViewBuilder private func sessions(_ host: HostBinding) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text("Sessions").font(.title.bold())
                Spacer()
                if relay.state == .connected || relay.state == .retrying {
                    Button("Disconnect") { relay.disconnect() }
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.muted)
                        .frame(minHeight: 36)
                }
            }
            Text(relay.sessions.isEmpty ? host.hostID : "\(host.hostID) · \(relay.sessions.count) live")
                .font(.subheadline)
                .foregroundStyle(Theme.muted)
                .textSelection(.enabled)
        }
        if relay.sessions.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                switch relay.state {
                case .connected:
                    Text("No sessions yet").font(.headline)
                    Text("The relay is connected. Sessions appear when your Mac sends activity.")
                case .connecting: InlineLoader("Waiting for your Mac…")
                case .retrying:
                    Text("Trying to reconnect").font(.headline)
                    Text("Confirm this phone in the Edith menu bar and keep your Mac online.")
                case .unavailable: Text("Your Mac didn’t provide a relay address. Check its pairing settings.")
                case .denied: Text("Check your sign-in and paired devices in Settings.")
                case .offline: Text("Disconnected from your Mac.")
                }
                if relay.state != .connected && relay.state != .connecting && relay.state != .unavailable {
                    Button("Reconnect") { model.select(host) }.frame(minHeight: 44).foregroundStyle(Theme.success)
                }
            }
            .panel()
        } else {
            VStack(spacing: 0) {
                ForEach(Array(sortedSessions.enumerated()), id: \.element.id) { index, session in
                    let dotColor = sessionDotColor(session)
                    if index > 0 {
                        Divider()
                            .overlay(Theme.line)
                            .padding(.leading, 68)
                    }
                    NavigationLink(value: Destination.session(session.id, session.epoch)) {
                        HStack(spacing: 12) {
                            BrandMark(
                                name: session.displayTitle,
                                size: 40,
                                fallbackGlyph: session.tier == "ObservedHook" ? "eye" : "terminal"
                            )
                            VStack(alignment: .leading, spacing: 3) {
                                Text(session.displayTitle)
                                    .font(.body.weight(.semibold))
                                    .foregroundStyle(Theme.ink)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                                Text(session.tierName)
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 8)
                            if dotColor == Theme.warning {
                                HStack(spacing: 5) {
                                    Circle().fill(Theme.warning).frame(width: 6, height: 6)
                                    Text(session.statusText)
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(Theme.warning)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(Theme.warning.opacity(0.12), in: Capsule())
                            } else {
                                HStack(spacing: 6) {
                                    Circle().fill(dotColor).frame(width: 7, height: 7)
                                    Text(session.statusText)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(dotColor == Theme.accent ? Theme.success : Theme.muted)
                                }
                            }
                            Glyph("chevron-right", size: 15)
                                .foregroundStyle(Theme.muted.opacity(0.7))
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 13)
                        .frame(maxWidth: .infinity, minHeight: 66, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .strokeBorder(Theme.line)
            }
            if let target = steerable.first(where: { $0.id == selectedID }) ?? steerable.first {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Quick steer").font(.headline)
                    Menu {
                        ForEach(steerable) { session in
                            Button(session.displayTitle) { selectedID = session.id }
                        }
                    } label: {
                        HStack(spacing: 8) {
                            BrandMark(name: target.displayTitle, size: 22)
                            Text(target.displayTitle).lineLimit(1).truncationMode(.tail)
                        }
                        .frame(minHeight: 44)
                    }
                    SteerBar(title: "Send instructions", enabled: true) { message in
                        await model.send(.steer(message), to: target)
                    }
                    .id(Destination.session(target.id, target.epoch))
                    .padding(.horizontal, -16)
                }
            }
        }
    }
}

private struct ExampleTerminal: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("$ swift test").foregroundStyle(Theme.ink)
            Text("Building for debugging…").foregroundStyle(Theme.muted)
            Text("12 tests passed").foregroundStyle(Theme.success)
            HStack(spacing: 6) {
                Text("$")
                Rectangle().fill(Theme.accent).frame(width: 8, height: 15)
            }
        }
        .font(Theme.mono).panel(Theme.sunken)
    }
}

private struct ExampleView: View {
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text("Read-only example · No Mac connected").font(.subheadline).foregroundStyle(Theme.muted)
                ExampleTerminal()
                VStack(alignment: .leading, spacing: 12) {
                    Text("Sample permission request").font(.headline)
                    Text("Run the full test suite in the release configuration?")
                    Text("swift test -c release").font(Theme.mono).panel(Theme.sunken)
                    Text("In a live session, review the command and choose one of the options your agent provides.")
                        .font(.callout).foregroundStyle(Theme.muted)
                }.panel()
            }
            .padding(20).frame(maxWidth: 720)
        }
        .background(Theme.paper).navigationTitle("Example session")
    }
}
