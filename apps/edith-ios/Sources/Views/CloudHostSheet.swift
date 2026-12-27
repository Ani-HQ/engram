import SwiftUI
import UIKit

/// Shared host kind icon using bundled Lucide glyphs for cloud/Linux and SF Symbol `laptopcomputer` for Mac.
struct HostKindIcon: View {
    let kind: HostKind
    var size: CGFloat = DS.iconMD
    var color: Color = Theme.muted

    var body: some View {
        switch kind {
        case .cloud:
            Glyph("cloud", size: size)
                .foregroundStyle(color)
        case .linux:
            Glyph("terminal", size: size)
                .foregroundStyle(color)
        case .mac:
            Image(systemName: "laptopcomputer")
                .font(.system(size: size, weight: .medium))
                .foregroundStyle(color)
        }
    }
}

/// Framed host kind badge matching `IconTile` proportions (`round(size * 0.28)`).
struct HostKindTile: View {
    let kind: HostKind
    var size: CGFloat = 32
    var tone: StatusTone = .neutral
    var iconSize: CGFloat? = nil

    var body: some View {
        let radius = round(size * 0.28)
        let resolvedIconSize = iconSize ?? round(size * 0.5)
        ZStack {
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .fill(tone == .neutral ? Theme.sunken : tone.background)
            HostKindIcon(kind: kind, size: resolvedIconSize, color: tone.foreground)
        }
        .frame(width: size, height: size)
        .overlay {
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .strokeBorder(tone == .neutral ? Theme.line : tone.border, lineWidth: DS.hairline)
        }
        .accessibilityHidden(true)
    }
}

enum HostKindInference {
    static func kind(
        for binding: HostBinding,
        activeHost: HostBinding?,
        catalog: HostCatalog?,
        cloudHosts: [CloudHostRecord]
    ) -> HostKind {
        if binding.id == activeHost?.id, let catalogKind = catalog?.hostKind {
            return catalogKind
        }
        if let matched = cloudHosts.first(where: {
            guard let hostId = $0.hostId, !hostId.isEmpty else { return false }
            return hostId == binding.hostID
        }) {
            return matched.hostKind
        }
        return .mac
    }
}

struct CloudHostSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss

    var skipInitialRefresh: Bool = false

    @State private var newLabel = ""
    @State private var newProvider = "cloudrun"
    @State private var newRegion = ""
    @State private var newRepoURL = ""
    @State private var creating = false
    @State private var busyHostIDs: Set<String> = []
    @State private var terminatingHost: CloudHostRecord?
    @State private var confirmingTerminate = false
    @State private var copiedHostID: String?
    @State private var copyTick = 0
    @State private var lastCreatedInstructions: (label: String, mode: String?, command: String)?
    @FocusState private var labelFocused: Bool
    @FocusState private var regionFocused: Bool
    @FocusState private var repoFocused: Bool

    private var repoURLError: String? {
        let trimmed = newRepoURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard let url = URLComponents(string: trimmed),
              url.scheme?.lowercased() == "https",
              let host = url.host, !host.isEmpty else {
            return "Enter a valid HTTPS repository URL."
        }
        return nil
    }

    private var canSubmitNewHost: Bool {
        !creating
            && model.gateway?.workspaceID != nil
            && !newLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && repoURLError == nil
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: DS.s5) {
                    if model.gateway?.workspaceID == nil {
                        EmptyStateCard(
                            glyph: "lock",
                            title: "Sign in required",
                            message: "Sign in to your gateway in Settings to manage cloud computers and SSH hosts."
                        )
                    } else {
                        if let error = model.cloudHostsError {
                            Notice(
                                text: error,
                                icon: "circle-alert",
                                tone: .danger,
                                actionTitle: "Retry",
                                isActionLoading: model.cloudHostsLoading
                            ) {
                                Task { await model.refreshCloudHosts() }
                            }
                        }

                        if !model.cloudHostsRunnerConfigured && !model.cloudHostsLoading {
                            Notice(
                                text: "No cloud runner is configured on this gateway yet. Creating a host generates manual Docker or SSH setup instructions.",
                                icon: "info",
                                tone: .warning
                            )
                        }

                        if let created = lastCreatedInstructions {
                            createdInstructionCard(created)
                        }

                        hostsListSection
                        newHostSection
                    }
                }
                .padding(.horizontal, DS.s5)
                .padding(.vertical, DS.s4)
                .edithContentWidth()
            }
            .background(Theme.paper.ignoresSafeArea())
            .foregroundStyle(Theme.ink)
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Cloud computers")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .disabled(creating)
                }
            }
            .refreshable {
                await model.refreshCloudHosts()
            }
            .task {
                if !skipInitialRefresh, model.gateway?.workspaceID != nil {
                    await model.refreshCloudHosts()
                }
            }
            .task(id: copyTick) {
                guard copiedHostID != nil else { return }
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
                if !Task.isCancelled { copiedHostID = nil }
            }
            .confirmationDialog(
                "Terminate this host?",
                isPresented: $confirmingTerminate,
                titleVisibility: .visible,
                presenting: terminatingHost
            ) { host in
                Button("Terminate host", role: .destructive) {
                    terminate(host)
                }
                Button("Cancel", role: .cancel) {}
            } message: { host in
                Text("Remove \(host.label) from this workspace.")
            }
        }
        .tint(Theme.accent)
        .interactiveDismissDisabled(creating)
    }

    // MARK: - Sections

    @ViewBuilder
    private var hostsListSection: some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            SectionHeader(
                "Registered hosts",
                count: model.cloudHosts.isEmpty ? nil : model.cloudHosts.count,
                uppercase: true
            ) {
                if model.cloudHostsLoading && !model.cloudHosts.isEmpty {
                    EdithPixelLoader(variant: .dots, size: .sm, tint: Theme.accent)
                        .accessibilityLabel("Refreshing hosts")
                }
            }
            .padding(.horizontal, DS.s1)

            if model.cloudHostsLoading && model.cloudHosts.isEmpty {
                SurfaceCard(padding: DS.s5) {
                    InlineLoader("Checking cloud hosts…", variant: .orbit)
                        .padding(.vertical, DS.s1)
                }
            } else if model.cloudHosts.isEmpty {
                EmptyStateCard(
                    glyph: "cloud",
                    title: "No cloud or SSH hosts",
                    message: "Create a cloud computer or SSH host below to connect another environment."
                )
            } else {
                GroupedListCard {
                    ForEach(Array(model.cloudHosts.enumerated()), id: \.element.id) { index, host in
                        if index > 0 { InsetDivider(inset: DS.s4) }
                        hostRow(host)
                    }
                }
            }
        }
    }

    private func hostRow(_ host: CloudHostRecord) -> some View {
        let isBusy = busyHostIDs.contains(host.id)
        let showManualNotice = host.isManualProvisioning
            || (!model.cloudHostsRunnerConfigured && host.instructions?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
        let metadataParts = [
            host.providerLabel,
            host.region,
            host.hostId
        ].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }

        return VStack(alignment: .leading, spacing: DS.s3) {
            HStack(alignment: .center, spacing: DS.s3) {
                HostKindTile(
                    kind: host.hostKind,
                    size: 36,
                    tone: host.statusTone == .success ? .accent : .neutral,
                    iconSize: DS.iconMD
                )

                VStack(alignment: .leading, spacing: DS.s0_5) {
                    Text(host.label)
                        .font(Theme.rowTitle)
                        .foregroundStyle(Theme.ink)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    MetadataFlow(segments: metadataParts, font: Theme.meta, color: Theme.muted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                StatusPill(
                    label: host.statusLabel,
                    tone: host.statusTone,
                    dot: true,
                    pulsing: host.statusTone == .accent,
                    compact: true
                )
                .fixedSize(horizontal: true, vertical: false)
            }

            if let lastError = host.lastError, !lastError.isEmpty {
                Notice(text: lastError, icon: "circle-alert", tone: .danger)
            }

            if showManualNotice {
                manualProvisionNotice(host)
            }

            HStack(spacing: DS.s2) {
                if isBusy {
                    EdithPixelLoader(variant: .dots, size: .sm, tint: Theme.accent)
                        .frame(minHeight: DS.minTap)
                        .accessibilityLabel("Updating host")
                } else {
                    if host.canWake {
                        hostActionButton(title: "Wake", tone: .accent) {
                            wake(host)
                        }
                    }
                    if host.canSleep {
                        hostActionButton(title: "Sleep", tone: .neutral) {
                            sleep(host)
                        }
                    }
                }

                Spacer(minLength: DS.s2)

                Button {
                    terminatingHost = host
                    confirmingTerminate = true
                } label: {
                    Text("Terminate")
                        .font(Theme.meta.weight(.semibold))
                        .foregroundStyle(Theme.danger)
                        .lineLimit(1)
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
                .disabled(isBusy)
            }
        }
        .padding(.horizontal, DS.s4)
        .padding(.vertical, DS.s3)
    }

    private func manualProvisionNotice(_ host: CloudHostRecord) -> some View {
        let modeText: String = {
            if host.provisioningMode == "manual_ssh" {
                return "Manual SSH setup — run this bootstrap command on your host."
            }
            return "No cloud runner is configured yet. Run this Docker command on a host to connect it."
        }()
        let command = host.instructions?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let isCopied = copiedHostID == host.id

        return VStack(alignment: .leading, spacing: DS.s2) {
            Notice(text: modeText, icon: "info", tone: .warning)
            if !command.isEmpty {
                CodeBlock(
                    text: command,
                    label: host.provisioningMode == "manual_ssh" ? "ssh bootstrap" : "docker",
                    copyable: false,
                    inset: true,
                    wrap: true
                )
                Button {
                    UIPasteboard.general.string = command
                    copiedHostID = host.id
                    copyTick += 1
                } label: {
                    HStack(spacing: DS.s1) {
                        Glyph(isCopied ? "check" : "copy", size: 12)
                        Text(isCopied ? "Copied" : "Copy command")
                            .lineLimit(1)
                    }
                    .font(Theme.meta.weight(.semibold))
                    .foregroundStyle(isCopied ? Theme.success : Theme.ink)
                    .padding(.horizontal, DS.s3)
                    .frame(minHeight: DS.minTap)
                    .background(Theme.surfaceField, in: Capsule())
                    .overlay {
                        Capsule()
                            .strokeBorder(isCopied ? Theme.success.opacity(0.35) : Theme.line, lineWidth: DS.hairline)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(TactilePressStyle(pressedBackground: Color.clear, cornerRadius: DS.rPill, scale: 0.97))
            }
        }
    }

    private func createdInstructionCard(_ created: (label: String, mode: String?, command: String)) -> some View {
        let copyKey = "created:\(created.label)"
        let isCopied = copiedHostID == copyKey
        return SurfaceCard(padding: DS.s4) {
            VStack(alignment: .leading, spacing: DS.s3) {
                Notice(
                    text: created.mode == "manual_ssh"
                        ? "Created \(created.label). Run the SSH bootstrap command below to connect."
                        : "Created \(created.label). No cloud runner is configured yet, so run this command manually.",
                    icon: "info",
                    tone: .warning
                )
                CodeBlock(
                    text: created.command,
                    label: created.mode == "manual_ssh" ? "ssh bootstrap" : "docker",
                    copyable: false,
                    inset: true,
                    wrap: true
                )
                Button {
                    UIPasteboard.general.string = created.command
                    copiedHostID = copyKey
                    copyTick += 1
                } label: {
                    HStack(spacing: DS.s1) {
                        Glyph(isCopied ? "check" : "copy", size: 12)
                        Text(isCopied ? "Copied" : "Copy command")
                            .lineLimit(1)
                    }
                }
                .buttonStyle(SecondaryAction())
            }
        }
    }

    private var newHostSection: some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            SectionHeader("New host", uppercase: true)
                .padding(.horizontal, DS.s1)

            SurfaceCard(padding: DS.s4) {
                VStack(alignment: .leading, spacing: DS.s4) {
                    VStack(alignment: .leading, spacing: DS.s1) {
                        Text("Provider")
                            .font(Theme.meta.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                        EdithSegmented(
                            selection: $newProvider,
                            options: [
                                EdithSegmentedOption(value: "cloudrun", label: "Cloud"),
                                EdithSegmentedOption(value: "linux", label: "SSH Linux"),
                                EdithSegmentedOption(value: "mac", label: "SSH Mac")
                            ]
                        )
                    }

                    VStack(alignment: .leading, spacing: DS.s1) {
                        Text("Label")
                            .font(Theme.meta.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                        RecessedTextInput(
                            placeholder: newProvider == "cloudrun" ? "e.g. dev-cloud-1" : "e.g. office-linux",
                            text: $newLabel,
                            focused: $labelFocused,
                            lineLimit: 1...1
                        )
                        .accessibilityLabel("Host label")
                    }

                    if newProvider == "cloudrun" {
                        VStack(alignment: .leading, spacing: DS.s1) {
                            Text("Region (optional)")
                                .font(Theme.meta.weight(.semibold))
                                .foregroundStyle(Theme.muted)
                            RecessedTextInput(
                                placeholder: "us-central1",
                                text: $newRegion,
                                focused: $regionFocused,
                                lineLimit: 1...1,
                                monospaced: true
                            )
                            .accessibilityLabel("Region")
                        }
                    }

                    VStack(alignment: .leading, spacing: DS.s1) {
                        Text("Repository URL (optional)")
                            .font(Theme.meta.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                        RecessedTextInput(
                            placeholder: "https://github.com/org/repo",
                            text: $newRepoURL,
                            focused: $repoFocused,
                            lineLimit: 1...2,
                            monospaced: true,
                            invalid: repoURLError != nil
                        )
                        .accessibilityLabel("Repository URL")
                        if let repoURLError {
                            Text(repoURLError)
                                .font(Theme.meta)
                                .foregroundStyle(Theme.danger)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }

                    Button {
                        createHost()
                    } label: {
                        LoadingLabel(
                            title: model.cloudHostsRunnerConfigured ? "Create host" : "Generate setup command",
                            loadingTitle: "Creating host…",
                            glyph: "plus",
                            isLoading: creating
                        )
                    }
                    .buttonStyle(PrimaryAction(isLoading: creating))
                    .disabled(!canSubmitNewHost)
                }
            }
        }
    }

    private func hostActionButton(title: String, tone: StatusTone, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(Theme.meta.weight(.semibold))
                .foregroundStyle(tone == .accent ? Theme.accent : Theme.ink)
                .lineLimit(1)
                .padding(.horizontal, DS.s3)
                .padding(.vertical, 6)
                .background(tone == .accent ? Theme.accentTint : Theme.surfaceField, in: Capsule())
                .overlay {
                    Capsule()
                        .strokeBorder(tone == .accent ? Theme.accent.opacity(0.32) : Theme.line, lineWidth: DS.hairline)
                }
                .frame(minHeight: DS.minTap)
                .contentShape(Rectangle())
        }
        .buttonStyle(TactilePressStyle(pressedBackground: Color.clear, cornerRadius: DS.rPill, scale: 0.96))
    }

    // MARK: - Actions

    private func createHost() {
        guard canSubmitNewHost else { return }
        let label = newLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let provider = newProvider
        let region = provider == "cloudrun" ? newRegion : nil
        let repo = newRepoURL.trimmingCharacters(in: .whitespacesAndNewlines)
        creating = true
        labelFocused = false
        regionFocused = false
        repoFocused = false
        Task {
            defer { creating = false }
            guard let response = await model.createCloudHost(
                label: label,
                provider: provider,
                region: region,
                repoUrl: repo.isEmpty ? nil : repo
            ) else { return }
            newLabel = ""
            newRegion = ""
            newRepoURL = ""
            if let cmd = response.instructions?.combinedCommand, !cmd.isEmpty {
                lastCreatedInstructions = (
                    label: response.host.label,
                    mode: response.provisioningMode ?? response.instructions?.mode,
                    command: cmd
                )
            } else {
                lastCreatedInstructions = nil
            }
        }
    }

    private func wake(_ host: CloudHostRecord) {
        guard !busyHostIDs.contains(host.id) else { return }
        busyHostIDs.insert(host.id)
        Task {
            defer { busyHostIDs.remove(host.id) }
            _ = await model.wakeCloudHost(host.id)
        }
    }

    private func sleep(_ host: CloudHostRecord) {
        guard !busyHostIDs.contains(host.id) else { return }
        busyHostIDs.insert(host.id)
        Task {
            defer { busyHostIDs.remove(host.id) }
            _ = await model.sleepCloudHost(host.id)
        }
    }

    private func terminate(_ host: CloudHostRecord) {
        guard !busyHostIDs.contains(host.id) else { return }
        busyHostIDs.insert(host.id)
        Task {
            defer { busyHostIDs.remove(host.id) }
            _ = await model.terminateCloudHost(host.id)
        }
    }
}
