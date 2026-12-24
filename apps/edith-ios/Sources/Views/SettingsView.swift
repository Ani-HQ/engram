import SwiftUI
import UserNotifications

struct SettingsView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var notifications: NotificationManager
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("appearance") private var appearance = "system"
    @State private var signingIn = false
    @State private var pairing = false
    @State private var devices: [RemoteDevice] = []
    @State private var selected: RemoteDevice?
    @State private var confirming = false
    @State private var revoking = false
    @State private var requestingAlerts = false
    @State private var sendingTestAlert = false
    @State private var loadID: UUID?
    @State private var issue: String?
    @State private var notice: String?

    private var workspace: String {
        "\(model.gatewayURL)/\(model.gateway?.workspaceID ?? 0)"
    }

    var body: some View {
        NavigationStack {
            Form {
                if model.gateway?.workspaceName == nil {
                    account
                }
                macs
                if model.gateway?.workspaceID != nil { deviceList }
                alerts
                Section("Appearance") {
                    Picker("Theme", selection: $appearance) {
                        Text("System").tag("system")
                        Text("Light").tag("light")
                        Text("Dark").tag("dark")
                    }
                }
                .listRowBackground(Theme.surface)
                GatewaySection()
                if let name = model.gateway?.workspaceName {
                    Section {
                        Button("Sign out on this device") {
                            do { try model.signOut() }
                            catch { notice = gatewayProblem(error) }
                        }
                    } footer: {
                        Text("Signed in to \(name). Signing out keeps your paired Macs for this account.")
                    }
                    .listRowBackground(Theme.surface)
                }
            }
            .disabled(revoking)
            .scrollContentBackground(.hidden)
            .background(Theme.paper)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.disabled(revoking)
                }
            }
            .refreshable { await reload() }
            .task(id: workspace) {
                devices = []
                selected = nil
                await reload()
            }
            .onChange(of: scenePhase) {
                if scenePhase == .active { Task { await notifications.refresh() } }
            }
            .sheet(isPresented: $signingIn, onDismiss: { Task { await reload() } }) {
                SignInSheetView()
            }
            .sheet(isPresented: $pairing, onDismiss: { Task { await reload() } }) {
                PairDeviceView()
            }
            .confirmationDialog("Revoke this device?", isPresented: $confirming,
                                titleVisibility: .visible, presenting: selected) { device in
                Button("Revoke device", role: .destructive) { revoke(device) }
                Button("Cancel", role: .cancel) {}
            } message: { device in
                Text("Remove access for \(device.label) on \(device.hostId)? You’ll need a new pairing code to reconnect.")
            }
            .alert("Device access", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })) {
                Button("OK") { notice = nil }
            } message: { Text(notice ?? "") }
        }
        .interactiveDismissDisabled(revoking)
        .tint(Theme.accent)
    }

    private var account: some View {
        Section {
            Button { signingIn = true } label: {
                Label("Sign in with email", systemImage: "arrow.right.circle.fill")
                    .foregroundStyle(Theme.accent)
            }
        } header: {
            Text("Account")
        } footer: {
            Text("Sign in with a 4-digit email code when away from your Mac, or tap Pair a Mac below to scan your Mac’s QR code and sign in in one step.")
        }
        .listRowBackground(Theme.surface)
    }

    private var macs: some View {
        Section("Paired Macs") {
            if model.hosts.isEmpty {
                Text("No Macs paired on this device yet.").foregroundStyle(Theme.muted)
            }
            ForEach(model.hosts) { host in
                let active = host.id == model.activeHost?.id
                let revoked = devices.contains { $0.id == host.id && $0.revokedAt != nil }
                Button { model.select(host) } label: {
                    HStack {
                        Text(host.hostID).foregroundStyle(.primary).multilineTextAlignment(.leading)
                        Spacer()
                        if revoked { Text("Revoked").foregroundStyle(Theme.muted) }
                        else if active { Glyph("check", size: 20) }
                    }
                }
                .accessibilityValue(revoked ? "Revoked" : active ? "Selected" : "Select this Mac")
                .disabled(active || revoked)
            }
            Button { pairing = true } label: {
                Label { Text(model.hosts.isEmpty ? "Pair a Mac" : "Pair another Mac") } icon: {
                    Glyph("plus", size: 20)
                }
            }
        }
        .listRowBackground(Theme.surface)
    }

    private var deviceList: some View {
        Section("Workspace devices") {
            if revoking { InlineLoader("Revoking device…") }
            else if loadID != nil { InlineLoader("Checking devices…") }
            else if let issue {
                Text(issue).foregroundStyle(Theme.muted)
                Button("Try again") { Task { await reload() } }
            } else if devices.isEmpty {
                Text("No devices in this workspace yet.").foregroundStyle(Theme.muted)
            }
            ForEach(devices) { device in
                VStack(alignment: .leading, spacing: 4) {
                    Text(device.label).font(.headline)
                    Text("\(device.hostId) · \(device.kind)").font(.subheadline).foregroundStyle(Theme.muted)
                    if device.revokedAt != nil {
                        Text("Revoked").font(.callout).foregroundStyle(Theme.muted)
                    } else {
                        Button("Revoke access", role: .destructive) {
                            selected = device
                            confirming = true
                        }
                        .buttonStyle(.borderless)
                        .frame(minHeight: 44)
                        .disabled(loadID != nil || issue != nil)
                    }
                }
                .padding(.vertical, 4)
            }
        }
        .listRowBackground(Theme.surface)
    }

    private var alerts: some View {
        Section("Notifications") {
            Label { Text(permission) } icon: { Glyph("bell", size: 20).foregroundStyle(Theme.muted) }
            if notifications.authorizationStatus == .notDetermined {
                Button("Allow notifications") {
                    requestingAlerts = true
                    Task {
                        await notifications.requestPermission()
                        await model.syncAPNsRegistration()
                        model.syncNotifications()
                        requestingAlerts = false
                    }
                }
                .disabled(requestingAlerts)
            } else if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
                Button("Open notification settings") { openURL(url) }
            }
            if model.gateway?.workspaceID != nil, notifications.pushRegistered {
                Label("Push alerts active on this iPhone", systemImage: "checkmark.circle.fill")
                    .foregroundStyle(Theme.success)
                Button(sendingTestAlert ? "Sending test alert…" : "Send test alert") {
                    sendingTestAlert = true
                    Task {
                        defer { sendingTestAlert = false }
                        guard let gateway = model.gateway else { return }
                        do {
                            let sent = try await gateway.sendTestPush()
                            notice = sent > 0
                                ? "Test alert sent to \(sent) device\(sent == 1 ? "" : "s")."
                                : "No push devices received the test alert."
                        } catch {
                            notice = gatewayProblem(error)
                        }
                    }
                }
                .disabled(sendingTestAlert)
            } else if let note = notifications.pushStatusNote {
                Text(note).foregroundStyle(Theme.muted)
            } else if model.gateway?.workspaceID == nil {
                Text("Sign in to register this iPhone for real-time push alerts.")
                    .font(.footnote).foregroundStyle(Theme.muted)
            }
            if let error = notifications.errorMessage { Text(error).foregroundStyle(Theme.muted) }
            Text("Edith sends lock-screen alerts without commands or secrets. Unlock and open Edith to review the full request.")
                .font(.footnote).foregroundStyle(Theme.muted)
        }
        .listRowBackground(Theme.surface)
    }

    private var permission: String {
        switch notifications.authorizationStatus {
        case .authorized: "Allowed"
        case .denied: "Turned off in Settings"
        case .notDetermined: "Get alerts for decisions and questions."
        case .provisional: "Delivered quietly"
        case .ephemeral: "Temporarily allowed"
        @unknown default: "Check notification settings"
        }
    }

    private func reload() async {
        let ticket = UUID()
        loadID = ticket
        issue = nil
        defer { if loadID == ticket { loadID = nil } }
        await notifications.refresh()
        guard let gateway = model.gateway, let id = gateway.workspaceID else { return }
        do {
            let latest = try await gateway.devices()
            guard ticket == loadID, gateway === model.gateway, gateway.workspaceID == id else { return }
            devices = latest
        } catch {
            guard !Task.isCancelled, ticket == loadID, gateway === model.gateway, gateway.workspaceID == id else { return }
            issue = gatewayProblem(error)
        }
    }

    private func revoke(_ device: RemoteDevice) {
        guard !revoking, devices.contains(device), device.revokedAt == nil else { return }
        revoking = true
        Task {
            defer { revoking = false }
            do {
                let outcome = try await model.revoke(device.id)
                notice = outcome.relayRevoked
                    ? "Access revoked in the workspace and on the relay."
                    : "Access revoked in the workspace. The relay hasn’t confirmed revocation."
                if outcome.hostRevocationPending { notice?.append(" The Mac still needs to sync.") }
            } catch { notice = gatewayProblem(error) }
            await reload()
        }
    }
}
