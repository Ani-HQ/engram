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
            ScrollView {
                VStack(alignment: .leading, spacing: DS.s6) {
                    if model.gateway?.workspaceName == nil {
                        account
                    }
                    macs
                    if model.gateway?.workspaceID != nil {
                        deviceList
                    }
                    alerts
                    appearanceSection
                    GatewaySection()
                    if let name = model.gateway?.workspaceName {
                        signOutSection(workspaceName: name)
                    }
                }
                .padding(.horizontal, DS.s4)
                .padding(.vertical, DS.s4)
                .edithContentWidth()
            }
            .disabled(revoking)
            .scrollContentBackground(.hidden)
            .background(Theme.paper.ignoresSafeArea())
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

    // MARK: - Sections

    private var account: some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            SectionHeader("Account", uppercase: true)
                .padding(.horizontal, DS.s1)
            GroupedListCard {
                Button { signingIn = true } label: {
                    HStack(spacing: DS.s3) {
                        iconTile("lock", tone: .accent)
                        Text("Sign in with email")
                            .font(Theme.rowTitle)
                            .foregroundStyle(Theme.accent)
                        Spacer(minLength: DS.s2)
                        Glyph("chevron-right", size: DS.iconSM)
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, DS.s4)
                    .padding(.vertical, DS.s3)
                    .frame(minHeight: DS.minTap + 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(TactilePressStyle(cornerRadius: DS.rPanel))
            }
            Text("Sign in with a 4-digit email code when away from your Mac, or tap Pair a Mac below to scan your Mac’s QR code and sign in in one step.")
                .font(Theme.meta)
                .foregroundStyle(Theme.muted)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, DS.s1)
        }
    }

    private var macs: some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            SectionHeader("Paired Macs", count: model.hosts.isEmpty ? nil : model.hosts.count, uppercase: true)
                .padding(.horizontal, DS.s1)
            GroupedListCard {
                if model.hosts.isEmpty {
                    Text("No Macs paired on this device yet.")
                        .font(Theme.secondary)
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, DS.s4)
                        .padding(.vertical, DS.s3 + 2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    InsetDivider(inset: DS.s4)
                }

                ForEach(Array(model.hosts.enumerated()), id: \.element.id) { index, host in
                    if index > 0 { InsetDivider(inset: 58) }
                    let active = host.id == model.activeHost?.id
                    let revoked = devices.contains { $0.id == host.id && $0.revokedAt != nil }
                    Button { model.select(host) } label: {
                        HStack(spacing: DS.s3) {
                            iconTile("terminal", tone: active && !revoked ? .accent : .neutral)
                            Text(host.hostID)
                                .font(Theme.rowTitle)
                                .foregroundStyle(revoked ? Theme.muted : Theme.ink)
                                .multilineTextAlignment(.leading)
                            Spacer(minLength: DS.s2)
                            if revoked {
                                StatusPill(label: "Revoked", tone: .neutral, dot: true, compact: true)
                            } else if active {
                                HStack(spacing: DS.s2) {
                                    StatusPill(label: "Active", tone: .success, compact: true)
                                    Glyph("check", size: DS.iconMD)
                                        .foregroundStyle(Theme.accent)
                                }
                            }
                        }
                        .padding(.horizontal, DS.s4)
                        .padding(.vertical, DS.s3)
                        .frame(minHeight: DS.minTap + 8)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(TactilePressStyle(cornerRadius: 0))
                    .accessibilityValue(revoked ? "Revoked" : active ? "Selected" : "Select this Mac")
                    .disabled(active || revoked)
                }

                if !model.hosts.isEmpty { InsetDivider(inset: 58) }

                Button { pairing = true } label: {
                    HStack(spacing: DS.s3) {
                        iconTile("plus", tone: .accent)
                        Text(model.hosts.isEmpty ? "Pair a Mac" : "Pair another Mac")
                            .font(Theme.rowTitle)
                            .foregroundStyle(Theme.accent)
                        Spacer(minLength: DS.s2)
                        Glyph("chevron-right", size: DS.iconSM)
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, DS.s4)
                    .padding(.vertical, DS.s3)
                    .frame(minHeight: DS.minTap + 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(TactilePressStyle(cornerRadius: 0))
            }
        }
    }

    private var deviceList: some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            SectionHeader("Workspace devices", count: devices.isEmpty ? nil : devices.count, uppercase: true)
                .padding(.horizontal, DS.s1)

            if revoking {
                SurfaceCard(padding: DS.s4) {
                    InlineLoader("Revoking device…")
                }
            } else if loadID != nil {
                SurfaceCard(padding: DS.s4) {
                    InlineLoader("Checking devices…")
                }
            } else if let issue {
                Notice(text: issue, icon: "circle-alert", tone: .warning, actionTitle: "Try again") {
                    Task { await reload() }
                }
            } else if devices.isEmpty {
                SurfaceCard(padding: DS.s4) {
                    Text("No devices in this workspace yet.")
                        .font(Theme.secondary)
                        .foregroundStyle(Theme.muted)
                }
            } else {
                GroupedListCard {
                    ForEach(Array(devices.enumerated()), id: \.element.id) { index, device in
                        if index > 0 { InsetDivider(inset: DS.s4) }
                        HStack(alignment: .center, spacing: DS.s3) {
                            VStack(alignment: .leading, spacing: DS.s0_5) {
                                Text(device.label)
                                    .font(Theme.rowTitle)
                                    .foregroundStyle(device.revokedAt != nil ? Theme.muted : Theme.ink)
                                Text("\(device.hostId) · \(device.kind)")
                                    .font(Theme.secondary)
                                    .foregroundStyle(Theme.muted)
                            }
                            Spacer(minLength: DS.s2)
                            if device.revokedAt != nil {
                                StatusPill(label: "Revoked", tone: .neutral, dot: true, compact: true)
                            } else {
                                Button {
                                    selected = device
                                    confirming = true
                                } label: {
                                    Text("Revoke access")
                                        .font(Theme.meta)
                                        .foregroundStyle(Theme.danger)
                                        .padding(.horizontal, DS.s3)
                                        .padding(.vertical, 6)
                                        .background(Theme.dangerTint, in: Capsule())
                                        .overlay {
                                            Capsule()
                                                .strokeBorder(Theme.danger.opacity(0.28), lineWidth: DS.hairline)
                                        }
                                        .frame(minHeight: DS.minTap)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(TactilePressStyle(pressedBackground: Color.clear, cornerRadius: DS.rPill, scale: 0.96))
                                .disabled(loadID != nil || issue != nil)
                            }
                        }
                        .padding(.horizontal, DS.s4)
                        .padding(.vertical, DS.s2)
                        .frame(minHeight: DS.minTap + 12)
                    }
                }
            }
        }
    }

    private var alerts: some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            SectionHeader("Notifications", uppercase: true)
                .padding(.horizontal, DS.s1)

            GroupedListCard {
                HStack(spacing: DS.s3) {
                    iconTile("bell", tone: permissionBadge.tone)
                    VStack(alignment: .leading, spacing: DS.s0_5) {
                        Text("Push alerts")
                            .font(Theme.rowTitle)
                            .foregroundStyle(Theme.ink)
                        if permission != permissionBadge.label {
                            Text(permission)
                                .font(Theme.secondary)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                    Spacer(minLength: DS.s2)
                    StatusPill(
                        label: permissionBadge.label,
                        tone: permissionBadge.tone,
                        compact: true
                    )
                }
                .padding(.horizontal, DS.s4)
                .padding(.vertical, DS.s3)

                InsetDivider(inset: DS.s4)

                if notifications.authorizationStatus == .notDetermined {
                    Button {
                        requestingAlerts = true
                        Task {
                            await notifications.requestPermission()
                            await model.syncAPNsRegistration()
                            model.syncNotifications()
                            requestingAlerts = false
                        }
                    } label: {
                        HStack(spacing: DS.s2) {
                            if requestingAlerts {
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(Theme.accent)
                            }
                            Text("Allow notifications")
                                .font(Theme.rowTitle)
                                .foregroundStyle(Theme.accent)
                            Spacer(minLength: DS.s2)
                            Glyph("chevron-right", size: DS.iconSM)
                                .foregroundStyle(Theme.muted)
                        }
                        .padding(.horizontal, DS.s4)
                        .frame(minHeight: DS.minTap + 6)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(TactilePressStyle(cornerRadius: 0))
                    .disabled(requestingAlerts)
                } else if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
                    Button { openURL(url) } label: {
                        HStack {
                            Text("Open notification settings")
                                .font(Theme.rowTitle)
                                .foregroundStyle(Theme.ink)
                            Spacer(minLength: DS.s2)
                            Glyph("chevron-right", size: DS.iconSM)
                                .foregroundStyle(Theme.muted)
                        }
                        .padding(.horizontal, DS.s4)
                        .frame(minHeight: DS.minTap + 6)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(TactilePressStyle(cornerRadius: 0))
                }

                if model.gateway?.workspaceID != nil, notifications.pushRegistered {
                    InsetDivider(inset: DS.s4)
                    HStack(spacing: DS.s2 + 2) {
                        Glyph("circle-check", size: DS.iconMD)
                            .foregroundStyle(Theme.success)
                        Text("Push alerts active on this iPhone")
                            .font(Theme.secondary.weight(.medium))
                            .foregroundStyle(Theme.success)
                    }
                    .padding(.horizontal, DS.s4)
                    .padding(.vertical, DS.s3)
                    .frame(maxWidth: .infinity, alignment: .leading)

                    InsetDivider(inset: DS.s4)

                    Button {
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
                    } label: {
                        HStack(spacing: DS.s2) {
                            if sendingTestAlert {
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(Theme.accent)
                            }
                            Text(sendingTestAlert ? "Sending test alert…" : "Send test alert")
                                .font(Theme.rowTitle)
                                .foregroundStyle(sendingTestAlert ? Theme.muted : Theme.accent)
                            Spacer(minLength: DS.s2)
                        }
                        .padding(.horizontal, DS.s4)
                        .frame(minHeight: DS.minTap + 4)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(TactilePressStyle(cornerRadius: 0))
                    .disabled(sendingTestAlert)
                } else if let note = notifications.pushStatusNote {
                    InsetDivider(inset: DS.s4)
                    Text(note)
                        .font(Theme.secondary)
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, DS.s4)
                        .padding(.vertical, DS.s3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else if model.gateway?.workspaceID == nil {
                    InsetDivider(inset: DS.s4)
                    Text("Sign in to register this iPhone for real-time push alerts.")
                        .font(Theme.meta)
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, DS.s4)
                        .padding(.vertical, DS.s3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }

            if let error = notifications.errorMessage {
                Notice(text: error, icon: "triangle-alert", tone: .danger)
            }

            Text("Edith sends lock-screen alerts without commands or secrets. Unlock and open Edith to review the full request.")
                .font(Theme.meta)
                .foregroundStyle(Theme.muted)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, DS.s1)
        }
    }

    private var appearanceSection: some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            SectionHeader("Appearance", uppercase: true)
                .padding(.horizontal, DS.s1)
            SurfaceCard(padding: DS.s3) {
                Picker("Theme", selection: $appearance) {
                    Text("System").tag("system")
                    Text("Light").tag("light")
                    Text("Dark").tag("dark")
                }
                .pickerStyle(.segmented)
            }
        }
    }

    private func signOutSection(workspaceName: String) -> some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            GroupedListCard {
                Button {
                    do { try model.signOut() }
                    catch { notice = gatewayProblem(error) }
                } label: {
                    Text("Sign out on this device")
                        .font(Theme.rowTitle)
                        .foregroundStyle(Theme.danger)
                        .frame(maxWidth: .infinity, minHeight: DS.minTap + 6)
                        .contentShape(Rectangle())
                }
                .buttonStyle(TactilePressStyle(pressedBackground: Theme.dangerTint, cornerRadius: DS.rPanel))
            }
            Text("Signed in to \(workspaceName). Signing out keeps your paired Macs for this account.")
                .font(Theme.meta)
                .foregroundStyle(Theme.muted)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, DS.s1)
        }
        .padding(.top, DS.s2)
    }

    // MARK: - Helpers

    private func iconTile(_ glyph: String, tone: StatusTone) -> some View {
        ZStack {
            RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                .fill(tone == .neutral ? Theme.sunken : tone.background)
                .frame(width: 32, height: 32)
                .overlay {
                    RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                        .strokeBorder(tone == .neutral ? Theme.line : tone.border, lineWidth: DS.hairline)
                }
            Glyph(glyph, size: DS.iconMD)
                .foregroundStyle(tone.foreground)
        }
        .accessibilityHidden(true)
    }

    private var permissionBadge: (label: String, tone: StatusTone) {
        switch notifications.authorizationStatus {
        case .authorized: ("Allowed", .success)
        case .denied: ("Turned off", .danger)
        case .notDetermined: ("Not set", .neutral)
        case .provisional: ("Quiet", .warning)
        case .ephemeral: ("Temporary", .accent)
        @unknown default: ("Check", .neutral)
        }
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
