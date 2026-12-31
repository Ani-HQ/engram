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
    @State private var showingCloudHosts = false
    @State private var devices: [RemoteDevice] = []
    @State private var hasLoadedDevices = false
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
                    account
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
                    appVersionFooter
                }
                .padding(.horizontal, DS.s5)
                .padding(.vertical, DS.s4)
                .edithContentWidth()
            }
            .disabled(revoking)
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
                hasLoadedDevices = false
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
            .sheet(isPresented: $showingCloudHosts) {
                CloudHostSheet()
            }
            .confirmationDialog("Revoke this device?", isPresented: $confirming,
                                titleVisibility: .visible, presenting: selected) { device in
                Button("Revoke device", role: .destructive) { revoke(device) }
                Button("Cancel", role: .cancel) {}
            } message: { device in
                Text("\(device.label) on \(HostCatalog.friendlyHostName(device.hostId)) will need to be reconnected.")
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
                if let workspaceName = model.gateway?.workspaceName {
                    HStack(spacing: DS.s3) {
                        IconTile("shield-check", size: 32, tone: .success, iconSize: DS.iconMD)
                        VStack(alignment: .leading, spacing: DS.s0_5) {
                            Text(workspaceName)
                                .font(Theme.rowTitle)
                                .foregroundStyle(Theme.ink)
                                .lineLimit(1)
                            if let email = model.gateway?.email, !email.isEmpty {
                                Text(verbatim: email)
                                    .font(Theme.secondary)
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(1)
                            }
                        }
                        Spacer(minLength: DS.s2)
                        StatusPill(label: "Signed in", tone: .success, dot: true, compact: true)
                    }
                    .padding(.horizontal, DS.s4)
                    .padding(.vertical, DS.s3)
                    .frame(minHeight: DS.minTap + 8)
                } else {
                    Button { signingIn = true } label: {
                        HStack(spacing: DS.s3) {
                            IconTile("lock", size: 32, tone: .accent, iconSize: DS.iconMD)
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
            }
            if model.gateway?.workspaceName == nil {
                Text("Sign in once to reach all your computers and agents.")
                    .font(Theme.meta)
                    .foregroundStyle(Theme.muted)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, DS.s1)
            }
        }
    }

    private var macs: some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            SectionHeader("Computers", count: model.hosts.isEmpty ? nil : model.hosts.count, uppercase: true)
                .padding(.horizontal, DS.s1)
            GroupedListCard {
                if model.hosts.isEmpty {
                    Text("No computers connected")
                        .font(Theme.secondary)
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, DS.s4)
                        .padding(.vertical, DS.s3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    InsetDivider(inset: DS.s4)
                }

                ForEach(Array(model.hosts.enumerated()), id: \.element.id) { index, host in
                    if index > 0 { InsetDivider(inset: 60) }
                    let active = host.id == model.activeHost?.id
                    let revoked = devices.contains { $0.id == host.id && $0.revokedAt != nil }
                    let kind = HostKindInference.kind(
                        for: host,
                        activeHost: model.activeHost,
                        catalog: model.relay.hostCatalog,
                        cloudHosts: model.cloudHosts
                    )
                    PairedHostRow(
                        host: host,
                        kind: kind,
                        active: active,
                        revoked: revoked,
                        relay: model.relay
                    ) {
                        model.select(host)
                    }
                }

                if !model.hosts.isEmpty { InsetDivider(inset: 60) }

                Button { showingCloudHosts = true } label: {
                    HStack(spacing: DS.s3) {
                        HostKindTile(kind: .cloud, size: 32, tone: .accent, iconSize: DS.iconMD)
                        Text("Cloud computers")
                            .font(Theme.rowTitle)
                            .foregroundStyle(Theme.ink)
                        Spacer(minLength: DS.s2)
                        if !model.cloudHosts.isEmpty {
                            StatusPill(
                                label: "\(model.cloudHosts.count)",
                                tone: .neutral,
                                dot: false,
                                compact: true
                            )
                        }
                        Glyph("chevron-right", size: DS.iconSM)
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, DS.s4)
                    .padding(.vertical, DS.s3)
                    .frame(minHeight: DS.minTap + 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(TactilePressStyle(cornerRadius: 0))

                InsetDivider(inset: 60)

                Button { pairing = true } label: {
                    HStack(spacing: DS.s3) {
                        IconTile("plus", size: 32, tone: .accent, iconSize: DS.iconMD)
                        Text("Connect a computer")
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
            SectionHeader("Devices", count: devices.isEmpty ? nil : devices.count, uppercase: true) {
                if revoking || loadID != nil {
                    EdithPixelLoader(variant: .dots, size: .sm, tint: Theme.accent)
                        .accessibilityHidden(false)
                        .accessibilityLabel(revoking ? "Revoking device" : "Loading devices")
                }
            }
            .padding(.horizontal, DS.s1)

            if let issue, !revoking, loadID == nil {
                Notice(text: issue, icon: "circle-alert", tone: .warning, actionTitle: "Try again") {
                    Task { await reload() }
                }
            } else if !hasLoadedDevices && !revoking {
                SurfaceCard(padding: DS.s4) {
                    InlineLoader("Checking devices…")
                }
            } else if devices.isEmpty && !revoking && loadID == nil {
                SurfaceCard(padding: DS.s4) {
                    Text("No devices yet")
                        .font(Theme.secondary)
                        .foregroundStyle(Theme.muted)
                }
            }

            if !devices.isEmpty {
                let localIDs = Set(model.hosts.map { $0.deviceID.lowercased() })
                let keyCounts = Dictionary(grouping: devices) { "\($0.label)|\($0.hostId)" }.mapValues(\.count)
                GroupedListCard {
                    ForEach(Array(devices.enumerated()), id: \.element.id) { index, device in
                        if index > 0 { InsetDivider(inset: DS.s4) }
                        let isThisDevice = localIDs.contains(device.id.lowercased())
                        let hasDuplicate = (keyCounts["\(device.label)|\(device.hostId)"] ?? 0) > 1
                        let segments = device.metadataSegments(includeShortID: hasDuplicate).map { segment in
                            switch segment {
                            case "Live control": return "Full control"
                            case "Approve & steer": return "Approve & message"
                            case "View & steer": return "View & message"
                            default:
                                let cleaned = HostCatalog.friendlyHostName(segment)
                                return cleaned.isEmpty ? segment : cleaned
                            }
                        }
                        HStack(alignment: .center, spacing: DS.s3) {
                            VStack(alignment: .leading, spacing: DS.s1) {
                                HStack(spacing: DS.s2) {
                                    Text(device.label)
                                        .font(Theme.rowTitle)
                                        .foregroundStyle(device.revokedAt != nil ? Theme.muted : Theme.ink)
                                        .lineLimit(1)
                                    if isThisDevice {
                                        StatusPill(label: "This device", tone: .accent, dot: false, compact: true)
                                    }
                                }
                                MetadataFlow(segments: segments, font: Theme.meta, color: Theme.muted)
                            }
                            Spacer(minLength: DS.s2)
                            if device.revokedAt != nil {
                                StatusPill(label: "Revoked", tone: .neutral, dot: true, compact: true)
                            } else {
                                Button {
                                    selected = device
                                    confirming = true
                                } label: {
                                    Text("Revoke")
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
                    IconTile("bell", size: 32, tone: permissionBadge.tone, iconSize: DS.iconMD)
                    VStack(alignment: .leading, spacing: DS.s0_5) {
                        Text("Push alerts")
                            .font(Theme.rowTitle)
                            .foregroundStyle(Theme.ink)
                        if let subtitle = pushAlertsSubtitle {
                            Text(subtitle)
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

                if model.gateway?.workspaceID == nil {
                    Button { signingIn = true } label: {
                        HStack(spacing: DS.s2) {
                            Text("Sign in to enable push alerts")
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
                } else if notifications.authorizationStatus == .notDetermined {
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
                            Text("Allow notifications")
                                .font(Theme.rowTitle)
                                .foregroundStyle(Theme.accent)
                            Spacer(minLength: DS.s2)
                            Group {
                                if requestingAlerts {
                                    EdithPixelLoader(variant: .dots, size: .sm, tint: Theme.accent)
                                } else {
                                    Glyph("chevron-right", size: DS.iconSM)
                                        .foregroundStyle(Theme.muted)
                                }
                            }
                            .frame(width: DS.iconMD, alignment: .trailing)
                        }
                        .padding(.horizontal, DS.s4)
                        .frame(minHeight: DS.minTap + 6)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(TactilePressStyle(cornerRadius: 0))
                    .disabled(requestingAlerts)
                    .accessibilityLabel(requestingAlerts ? "Requesting notification permission" : "Allow notifications")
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

                if model.gateway?.workspaceID != nil, notifications.isPushActive {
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
                                notice = friendlyUserError(error)
                            }
                        }
                    } label: {
                        HStack(spacing: DS.s2) {
                            Text(sendingTestAlert ? "Sending test alert…" : "Send test alert")
                                .font(Theme.rowTitle)
                                .foregroundStyle(sendingTestAlert ? Theme.muted : Theme.accent)
                            Spacer(minLength: DS.s2)
                            Group {
                                if sendingTestAlert {
                                    EdithPixelLoader(variant: .dots, size: .sm, tint: Theme.accent)
                                }
                            }
                            .frame(width: DS.iconMD, alignment: .trailing)
                        }
                        .padding(.horizontal, DS.s4)
                        .frame(minHeight: DS.minTap + 4)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(TactilePressStyle(cornerRadius: 0))
                    .disabled(sendingTestAlert)
                    .accessibilityLabel(sendingTestAlert ? "Sending test alert" : "Send test alert")
                } else if model.gateway?.workspaceID != nil, let note = notifications.pushStatusNote {
                    InsetDivider(inset: DS.s4)
                    Text(note)
                        .font(Theme.secondary)
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, DS.s4)
                        .padding(.vertical, DS.s3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }

            if let error = notifications.errorMessage {
                Notice(text: error, icon: "triangle-alert", tone: .danger)
            }

            Text("Alerts never include commands or secrets.")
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
            EdithSegmented(
                selection: $appearance,
                options: [
                    EdithSegmentedOption(value: "system", label: "System"),
                    EdithSegmentedOption(value: "light", label: "Light"),
                    EdithSegmentedOption(value: "dark", label: "Dark")
                ]
            )
        }
    }

    private func signOutSection(workspaceName: String) -> some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            GroupedListCard {
                Button {
                    do { try model.signOut() }
                    catch { notice = friendlyUserError(error) }
                } label: {
                    Text("Sign out on this device")
                        .font(Theme.rowTitle)
                        .foregroundStyle(Theme.danger)
                        .frame(maxWidth: .infinity, minHeight: DS.minTap + 6)
                        .contentShape(Rectangle())
                }
                .buttonStyle(TactilePressStyle(pressedBackground: Theme.dangerTint, cornerRadius: DS.rPanel))
            }
            Text("Signed in to \(workspaceName). Connected computers are kept.")
                .font(Theme.meta)
                .foregroundStyle(Theme.muted)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, DS.s1)
        }
        .padding(.top, DS.s2)
    }

    private var appVersionFooter: some View {
        let info = Bundle.main.infoDictionary
        let version = (info?["CFBundleShortVersionString"] as? String) ?? "1.0"
        let build = (info?["CFBundleVersion"] as? String) ?? "1"
        return Text("Version \(version) (\(build))")
            .font(Theme.meta.monospacedDigit())
            .foregroundStyle(Theme.muted)
            .frame(maxWidth: .infinity, alignment: .center)
            .padding(.top, DS.s2)
    }

    // MARK: - Helpers

    private var pushAlertsSubtitle: String? {
        if model.gateway?.workspaceID != nil, notifications.isPushActive {
            return "Active on this iPhone"
        }
        if notifications.authorizationStatus == .notDetermined {
            return "Get alerts when an agent needs your input."
        }
        if notifications.authorizationStatus == .denied && notifications.pushRegistered {
            return "Notifications are turned off in iOS Settings."
        }
        return nil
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
            hasLoadedDevices = true
        } catch {
            guard !Task.isCancelled, ticket == loadID, gateway === model.gateway, gateway.workspaceID == id else { return }
            issue = friendlyUserError(error)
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
                    ? "Access removed for this device."
                    : "Access removed. Waiting for your Mac to confirm."
                if outcome.hostRevocationPending { notice?.append(" Open Edith on your Mac to finish syncing.") }
            } catch { notice = friendlyUserError(error) }
            await reload()
        }
    }
}

private struct PairedHostRow: View {
    let host: HostBinding
    let kind: HostKind
    let active: Bool
    let revoked: Bool
    @ObservedObject var relay: EdithRelaySession
    let onSelect: () -> Void

    private var catalog: HostCatalog? {
        active ? relay.hostCatalog : nil
    }

    private var hostKind: HostKind? { catalog?.hostKind }

    private var displayName: String {
        host.friendlyDisplayName(catalog: catalog)
    }

    var body: some View {
        Button(action: onSelect) {
            HStack(spacing: DS.s3) {
                HostKindTile(kind: kind, size: 32, tone: active && !revoked ? .accent : .neutral, iconSize: DS.iconMD)
                VStack(alignment: .leading, spacing: DS.s0_5) {
                    HStack(spacing: DS.s2) {
                        Text(displayName)
                            .font(Theme.rowTitle)
                            .foregroundStyle(revoked ? Theme.muted : Theme.ink)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        if let hostKind {
                            StatusPill(
                                label: hostKind.label,
                                tone: hostKind == .cloud ? .accent : .neutral,
                                icon: hostKind.glyph,
                                dot: false,
                                compact: true
                            )
                            .fixedSize(horizontal: true, vertical: false)
                        }
                    }
                    if let caption = catalog?.metadataCaption {
                        Text(caption)
                            .font(Theme.meta.monospacedDigit())
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: DS.s2)
                if revoked {
                    StatusPill(label: "Revoked", tone: .neutral, dot: true, compact: true)
                } else if active {
                    StatusPill(label: "Active", tone: .success, compact: true)
                }
            }
            .padding(.horizontal, DS.s4)
            .padding(.vertical, DS.s3)
            .frame(minHeight: DS.minTap + 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(TactilePressStyle(cornerRadius: 0))
        .accessibilityValue(revoked ? "Revoked" : active ? "Selected" : "Switch to this computer")
        .disabled(active || revoked)
    }
}
