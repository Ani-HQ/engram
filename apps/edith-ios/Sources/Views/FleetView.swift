import SwiftUI

struct FleetView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var relay: EdithRelaySession
    @EnvironmentObject private var notifications: NotificationManager
    @State private var pairing = false
    @State private var scanningQR = false
    @State private var pendingScannedCode: String?
    @State private var pendingManualEntry = false
    @State private var activeInitialCode: String?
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
                        Notice(text: error)
                        Button("Check again") { Task { await model.refresh() } }
                    }
                    if model.pendingCount > 0 { attention }
                    if let host = model.activeHost {
                        sessions(host)
                    } else {
                        onboarding
                    }
                    if model.refreshing && model.requests.isEmpty { ProgressView("Checking for requests…") }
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
                case .example: ExampleView()
                }
            }
            .sheet(isPresented: $scanningQR, onDismiss: handleScannerDismiss) {
                QRScannerSheet(
                    onCode: { value in pendingScannedCode = value },
                    onManualEntry: { pendingManualEntry = true }
                )
            }
            .sheet(isPresented: $pairing, onDismiss: { activeInitialCode = nil }) {
                PairDeviceView(initialCode: activeInitialCode)
            }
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

    private func handleScannerDismiss() {
        if let code = pendingScannedCode {
            pendingScannedCode = nil
            activeInitialCode = code
            pairing = true
        } else if pendingManualEntry {
            pendingManualEntry = false
            activeInitialCode = nil
            pairing = true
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

    private var attention: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Glyph("inbox")
                Text("Needs attention").font(.headline)
                Spacer()
                Text("\(model.pendingCount)").monospacedDigit()
            }
            .foregroundStyle(Theme.success)
            ForEach(relay.sessions) { session in
                ForEach(session.gates.filter { !$0.submitted && $0.expiresAt > .now }) { gate in
                    reviewLink(gate.summary, context: session.id, to: .session(session.id, session.epoch))
                }
            }
            ForEach(model.pending) { request in
                reviewLink(request.title, context: request.source == "native" ? request.product : "Agent report",
                           to: .request(request.id))
            }
        }
        .panel(Theme.accent.opacity(0.07))
    }

    private func reviewLink(_ title: String, context: String, to destination: Destination) -> some View {
        NavigationLink(value: destination) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).font(.body.weight(.medium)).lineLimit(2)
                    Text(context).font(.caption).foregroundStyle(Theme.muted)
                }
                Spacer()
                Glyph("chevron-right", size: 18)
            }
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder private func sessions(_ host: HostBinding) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Sessions").font(.largeTitle.bold())
            Text(host.hostID).foregroundStyle(Theme.muted).textSelection(.enabled)
        }
        if relay.sessions.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                switch relay.state {
                case .connected:
                    Text("No sessions yet").font(.headline)
                    Text("The relay is connected. Sessions appear when your Mac sends activity.")
                case .connecting: ProgressView("Waiting for your Mac…")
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
            ScrollView(.horizontal) {
                LazyHStack(spacing: 12) {
                    ForEach(relay.sessions) { session in
                        NavigationLink(value: Destination.session(session.id, session.epoch)) {
                            VStack(alignment: .leading, spacing: 12) {
                                HStack {
                                    Glyph(session.tier == "ObservedHook" ? "eye" : "terminal", size: 18)
                                    Text(session.tierName).font(.subheadline)
                                    Spacer()
                                    Glyph("chevron-right", size: 16)
                                }
                                .foregroundStyle(Theme.muted)
                                Text(session.displayTitle).font(.headline).lineLimit(2).truncationMode(.middle)
                                Text(session.statusText).font(.callout).foregroundStyle(Theme.success)
                            }
                            .panel().frame(width: 246)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            if let target = steerable.first(where: { $0.id == selectedID }) ?? steerable.first {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Quick steer").font(.headline)
                    Menu {
                        ForEach(steerable) { session in
                            Button(session.id) { selectedID = session.id }
                        }
                    } label: {
                        Text(target.id).lineLimit(1).truncationMode(.middle).frame(minHeight: 44)
                    }
                    SteerBar(title: "Send instructions", enabled: true) { message in
                        await model.send(.steer(message), to: target)
                    }
                    .id(Destination.session(target.id, target.epoch))
                    .padding(.horizontal, -16)
                }
            }
        }
        if relay.state == .connected || relay.state == .retrying {
            Button("Disconnect") { relay.disconnect() }
                .foregroundStyle(Theme.muted).frame(minHeight: 44)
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
