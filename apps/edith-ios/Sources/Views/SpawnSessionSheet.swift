import SwiftUI

/// Which folder the new session starts in.
enum SpawnDirectoryChoice: Hashable {
    case repo(String)
    case custom
}

/// `+ New session` sheet: pick an installed agent and a repository on the Mac,
/// optionally a first instruction, then start it through the host channel.
struct SpawnSessionSheet: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var relay: EdithRelaySession
    @ObservedObject var spawner: SpawnSessionCoordinator
    var initialRepoHint: String? = nil
    var initialPrompt: String? = nil
    var sheetTitle: String = "New session"
    @Environment(\.dismiss) private var dismiss
    @State private var agentID: String?
    @State private var directory: SpawnDirectoryChoice?
    @State private var customPath = ""
    @State private var prompt = ""
    @State private var catalogTimedOut = false
    @State private var catalogError: String?
    @State private var catalogAttemptID = UUID()
    @State private var confirmDismiss = false

    var body: some View {
        NavigationStack {
            SpawnSessionForm(
                catalog: relay.hostCatalog,
                catalogTimedOut: catalogTimedOut,
                catalogError: catalogError,
                allowed: relay.canSpawn,
                canTypePrompt: relay.caps.contains(.ptyWrite),
                phase: spawner.phase,
                initialRepoHint: initialRepoHint,
                agentID: $agentID,
                directory: $directory,
                customPath: $customPath,
                prompt: $prompt,
                onStart: start,
                onRefresh: refreshCatalog,
                onCheckStatus: { Task { await spawner.checkStatus() } },
                onReset: { spawner.reset() }
            )
            .navigationTitle(sheetTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(spawner.isBusy || spawner.hasCurrentPendingPrompt ? "Close" : "Cancel") {
                        if spawner.isBusy || spawner.hasCurrentPendingPrompt {
                            confirmDismiss = true
                        } else {
                            dismiss()
                        }
                    }
                    .foregroundStyle(Theme.ink)
                }
            }
            .confirmationDialog(
                "Session setup is still pending",
                isPresented: $confirmDismiss,
                titleVisibility: .visible
            ) {
                Button("Keep running in background") { dismiss() }
                if spawner.hasCurrentPendingPrompt {
                    Button("Cancel first instruction & close", role: .destructive) {
                        spawner.cancelCurrentPendingPrompt()
                        dismiss()
                    }
                }
                Button("Stay here", role: .cancel) {}
            } message: {
                Text("Closing this sheet does not stop a session that has already started.")
            }
        }
        .interactiveDismissDisabled(spawner.isBusy || spawner.hasCurrentPendingPrompt)
        .onAppear {
            spawner.reset()
            if prompt.isEmpty, let initialPrompt, !initialPrompt.isEmpty {
                prompt = initialPrompt
            }
            if relay.hostCatalog == nil { refreshCatalog() }
        }
        .task(id: catalogAttemptID) {
            guard relay.hostCatalog == nil else {
                catalogTimedOut = false
                catalogError = nil
                return
            }
            let currentAttempt = catalogAttemptID
            do { try await Task.sleep(for: .seconds(6)) } catch { return }
            if !Task.isCancelled, catalogAttemptID == currentAttempt, relay.hostCatalog == nil {
                catalogTimedOut = true
            }
        }
        .onChange(of: relay.hostCatalog) { previous, next in
            if next != nil {
                catalogTimedOut = false
                catalogError = nil
            } else if previous != nil {
                // Losing an existing catalog must restart the attempt timer so
                // the sheet never stalls on a permanent loader.
                catalogTimedOut = false
                catalogError = nil
                catalogAttemptID = UUID()
            }
        }
        .onChange(of: spawner.phase) { _, phase in
            if case .started = phase { dismiss() }
        }
    }

    private func refreshCatalog() {
        catalogTimedOut = false
        catalogError = nil
        let attempt = UUID()
        catalogAttemptID = attempt
        Task {
            do {
                try await relay.refreshHostCatalog()
            } catch {
                guard catalogAttemptID == attempt else { return }
                catalogError = "Couldn’t reach your Mac to load agents."
            }
        }
    }

    private func start() {
        guard let catalog = relay.hostCatalog, let agentID,
              let target = SpawnSessionForm.resolve(directory, customPath: customPath, catalog: catalog) else { return }
        let operation = SpawnOperation(agentID: agentID, cwd: target.path, repoID: target.repoID)
        let firstInstruction = relay.caps.contains(.ptyWrite) ? prompt : nil
        Task { await spawner.start(operation, prompt: firstInstruction) }
    }
}

/// Pure presentation of the spawn form, driven entirely by its inputs.
struct SpawnSessionForm: View {
    let catalog: HostCatalog?
    let catalogTimedOut: Bool
    var catalogError: String? = nil
    let allowed: Bool
    let canTypePrompt: Bool
    let phase: SpawnSessionCoordinator.Phase
    var initialRepoHint: String? = nil
    @Binding var agentID: String?
    @Binding var directory: SpawnDirectoryChoice?
    @Binding var customPath: String
    @Binding var prompt: String
    var onStart: () -> Void = {}
    var onRefresh: () -> Void = {}
    var onCheckStatus: () -> Void = {}
    var onReset: () -> Void = {}

    @FocusState private var pathFocused: Bool
    @FocusState private var promptFocused: Bool
    @State private var showAllRepos = false
    @State private var didApplyInitialDefaults = false

    static func matchDirectory(hint: String?, catalog: HostCatalog) -> (choice: SpawnDirectoryChoice, customPath: String)? {
        guard let raw = hint?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        let slug = (raw as NSString).lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
        if let exact = catalog.repos.first(where: { $0.path == raw }) {
            return (.repo(exact.id), "")
        }
        if !slug.isEmpty,
           let matched = catalog.repos.first(where: {
               $0.name.caseInsensitiveCompare(slug) == .orderedSame
                   || $0.name.caseInsensitiveCompare(raw) == .orderedSame
                   || $0.path.lowercased().hasSuffix("/\(slug.lowercased())")
           }) {
            return (.repo(matched.id), "")
        }
        if raw.hasPrefix("/"), case .success(let validated) = CustomPath.validate(raw, home: catalog.inferredHome) {
            return (.custom, validated)
        }
        return nil
    }

    static func resolve(_ choice: SpawnDirectoryChoice?, customPath: String,
                        catalog: HostCatalog) -> (path: String, repoID: String?)? {
        switch choice {
        case .repo(let id):
            return catalog.repos.first { $0.id == id }.map { ($0.path, $0.id) }
        case .custom:
            if case .success(let path) = CustomPath.validate(customPath, home: catalog.inferredHome) {
                return (path, nil)
            }
            return nil
        case nil:
            return nil
        }
    }

    private var busy: Bool {
        switch phase {
        case .submitting, .waitingForSession: true
        default: false
        }
    }

    private var canStart: Bool {
        guard allowed, !busy, let catalog, let agentID,
              catalog.installedAgents.contains(where: { $0.id == agentID }) else { return false }
        return Self.resolve(directory, customPath: customPath, catalog: catalog) != nil
    }

    private var loadingCTATitle: String {
        if case .waitingForSession = phase { return "Opening session…" }
        return "Starting session…"
    }

    private var hasBottomStatus: Bool {
        switch phase {
        case .failed, .timedOut: true
        default: false
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DS.s6) {
                if !allowed {
                    Notice(text: SpawnFailure.notPermitted.message, icon: "lock", tone: .warning)
                }
                if let catalog {
                    if let catalogError {
                        Notice(
                            text: catalogError,
                            icon: "circle-alert",
                            tone: .danger,
                            actionTitle: "Refresh",
                            action: onRefresh
                        )
                    }
                    agents(catalog)
                    directories(catalog)
                    firstInstruction
                } else if let catalogError {
                    EmptyStateCard(
                        glyph: "circle-alert",
                        title: "Couldn’t load agent list",
                        message: catalogError,
                        actionTitle: "Refresh",
                        action: onRefresh
                    )
                } else if catalogTimedOut {
                    EmptyStateCard(
                        glyph: "circle-alert",
                        title: "No agent list from your Mac",
                        message: "Update Edith on your Mac, then refresh.",
                        actionTitle: "Refresh",
                        action: onRefresh
                    )
                } else {
                    VStack(spacing: DS.s3) {
                        EdithPixelLoader(variant: .orbit, size: .lg, tint: Theme.accent)
                        Text("Checking installed agents…")
                            .font(Theme.secondary)
                            .foregroundStyle(Theme.muted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, DS.s10)
                    .accessibilityElement(children: .combine)
                }
            }
            .disabled(busy)
            .padding(.horizontal, DS.s5)
            .padding(.vertical, DS.s4)
            .edithContentWidth()
        }
        .background(Theme.paper)
        .foregroundStyle(Theme.ink)
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if catalog != nil || hasBottomStatus {
                VStack(spacing: 0) {
                    InsetDivider(color: Theme.line)
                    VStack(spacing: DS.s3) {
                        if hasBottomStatus {
                            status
                        }
                        if catalog != nil {
                            Button(action: onStart) {
                                LoadingLabel(
                                    title: "Start session",
                                    loadingTitle: loadingCTATitle,
                                    glyph: "plus",
                                    isLoading: busy
                                )
                            }
                            .buttonStyle(PrimaryAction(isLoading: busy))
                            .disabled(!canStart)
                        }
                    }
                    .padding(.horizontal, DS.s5)
                    .padding(.vertical, DS.s3)
                    .edithContentWidth()
                }
                .background(.regularMaterial)
            }
        }
        .onAppear(perform: reconcileSelection)
        .onChange(of: catalog) { reconcileSelection() }
    }

    private func reconcileSelection() {
        guard let catalog else { return }
        if !didApplyInitialDefaults {
            didApplyInitialDefaults = true
            if agentID == nil || !catalog.installedAgents.contains(where: { $0.id == agentID }) {
                agentID = catalog.installedAgents.first?.id
            }
            if case .repo(let id) = directory, !catalog.repos.contains(where: { $0.id == id }) {
                directory = nil
            }
            if directory == nil {
                if let matched = Self.matchDirectory(hint: initialRepoHint, catalog: catalog) {
                    directory = matched.choice
                    if !matched.customPath.isEmpty {
                        customPath = matched.customPath
                    }
                } else {
                    directory = catalog.repos.first.map { .repo($0.id) } ?? .custom
                }
            }
            return
        }
        // On subsequent refreshes, invalidate disappearing selections without auto-switching.
        if let currentAgent = agentID, !catalog.installedAgents.contains(where: { $0.id == currentAgent }) {
            agentID = nil
        }
        if case .repo(let id) = directory, !catalog.repos.contains(where: { $0.id == id }) {
            directory = nil
        }
    }

    // MARK: Sections

    @ViewBuilder
    private func agents(_ catalog: HostCatalog) -> some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            SectionHeader("Agent", uppercase: true)
            if catalog.installedAgents.isEmpty {
                EmptyStateCard(
                    glyph: "terminal",
                    title: "No supported agents found",
                    message: "Install a supported agent on your Mac, then refresh.",
                    actionTitle: "Refresh",
                    action: onRefresh
                )
            } else {
                GroupedListCard {
                    ForEach(Array(catalog.installedAgents.enumerated()), id: \.element.id) { index, agent in
                        if index > 0 { InsetDivider(inset: DS.s4 + DS.markLG + DS.s3) }
                        selectableRow(
                            selected: agentID == agent.id,
                            label: agent.label,
                            value: agent.wrapped ? "Auto-wrapped" : nil
                        ) {
                            agentID = agent.id
                        } content: {
                            BrandMark(name: agent.id, size: DS.markLG)
                            VStack(alignment: .leading, spacing: DS.s0_5) {
                                Text(agent.label)
                                    .font(Theme.rowTitle)
                                    .foregroundStyle(Theme.ink)
                                if agent.wrapped {
                                    Text("Auto-wrapped")
                                        .font(Theme.meta)
                                        .foregroundStyle(Theme.muted)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func directories(_ catalog: HostCatalog) -> some View {
        let visibleRepos = showAllRepos ? catalog.repos : Array(catalog.repos.prefix(5))
        VStack(alignment: .leading, spacing: DS.s2) {
            SectionHeader("Directory", uppercase: true)
            GroupedListCard {
                ForEach(Array(visibleRepos.enumerated()), id: \.element.id) { index, repo in
                    if index > 0 { InsetDivider(inset: DS.s4) }
                    let displayPath = abbreviate(repo.path, home: catalog.inferredHome)
                    selectableRow(
                        selected: directory == .repo(repo.id),
                        label: repo.name,
                        value: displayPath
                    ) {
                        directory = .repo(repo.id)
                    } content: {
                        VStack(alignment: .leading, spacing: DS.s0_5) {
                            Text(repo.name)
                                .font(Theme.rowTitle)
                                .foregroundStyle(Theme.ink)
                                .lineLimit(1)
                            Text(displayPath)
                                .font(Theme.monoSmall)
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                                .truncationMode(.head)
                        }
                    }
                }
                if !showAllRepos && catalog.repos.count > 5 {
                    InsetDivider(inset: DS.s4)
                    Button { showAllRepos = true } label: {
                        HStack(spacing: DS.s2) {
                            Text("Show all \(catalog.repos.count)")
                                .font(Theme.secondary.weight(.semibold))
                                .foregroundStyle(Theme.accent)
                            Spacer(minLength: DS.s2)
                            Glyph("chevron-down", size: DS.iconSM)
                                .foregroundStyle(Theme.accent)
                        }
                        .padding(.horizontal, DS.s4)
                        .frame(maxWidth: .infinity, minHeight: DS.minTap, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(TactilePressStyle(cornerRadius: 0))
                }
                if !catalog.repos.isEmpty { InsetDivider(inset: DS.s4) }
                selectableRow(selected: directory == .custom, label: "Custom path") {
                    directory = .custom
                    pathFocused = true
                } content: {
                    HStack(spacing: DS.s2) {
                        Glyph("plus", size: DS.iconSM)
                            .foregroundStyle(Theme.muted)
                        Text("Custom path")
                            .font(Theme.rowTitle)
                            .foregroundStyle(Theme.ink)
                    }
                }
            }
            if directory == .custom {
                customPathField(catalog)
            }
        }
    }

    private func customPathField(_ catalog: HostCatalog) -> some View {
        let validation = CustomPath.validate(customPath, home: catalog.inferredHome)
        let issue: CustomPathIssue? = {
            if case .failure(let issue) = validation, issue != .empty { return issue }
            return nil
        }()
        return SurfaceCard(padding: DS.s3) {
            VStack(alignment: .leading, spacing: DS.s2) {
                RecessedTextInput(
                    placeholder: catalog.inferredHome.map { "\($0)/repos/project" } ?? "/Users/you/repos/project",
                    text: $customPath, focused: $pathFocused, lineLimit: 1...3, monospaced: true,
                    invalid: issue != nil
                )
                .accessibilityLabel("Custom path")
                Text(issue?.message ?? "A Git repository in your home folder")
                    .font(Theme.meta)
                    .foregroundStyle(issue == nil ? Theme.muted : Theme.danger)
                    .padding(.horizontal, DS.s1)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder
    private var firstInstruction: some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            SectionHeader("First instruction", uppercase: true)
            if canTypePrompt {
                SurfaceCard(padding: DS.s3) {
                    VStack(alignment: .leading, spacing: DS.s2) {
                        RecessedTextInput(placeholder: "Optional first instruction…", text: $prompt, focused: $promptFocused)
                        Text("Typed once the session starts.")
                            .font(Theme.meta)
                            .foregroundStyle(Theme.muted)
                            .padding(.horizontal, DS.s1)
                    }
                }
            } else {
                HStack(alignment: .top, spacing: DS.s2) {
                    Glyph("lock", size: DS.iconSM)
                        .foregroundStyle(Theme.muted)
                        .padding(.top, 2)
                    Text("Enable Terminal keyboard on your Mac to use this.")
                        .font(Theme.meta)
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, DS.s1)
            }
        }
    }

    @ViewBuilder
    private var status: some View {
        switch phase {
        case .failed(let failure):
            Notice(text: failure.message, icon: "circle-alert", tone: .danger, actionTitle: "Dismiss", action: onReset)
        case .timedOut:
            Notice(
                text: "Not confirmed yet. Check Sessions before starting another.",
                icon: "triangle-alert", tone: .warning, actionTitle: "Check status", action: onCheckStatus
            )
        default:
            EmptyView()
        }
    }

    // MARK: Pieces

    private func selectableRow<Content: View>(
        selected: Bool, label: String, value: String? = nil, action: @escaping () -> Void, @ViewBuilder content: () -> Content
    ) -> some View {
        Button(action: action) {
            HStack(spacing: DS.s3) {
                content()
                Spacer(minLength: DS.s2)
                Glyph("check", size: DS.iconMD)
                    .foregroundStyle(Theme.accent)
                    .opacity(selected ? 1 : 0)
                    .frame(width: DS.iconMD, alignment: .center)
            }
            .padding(.horizontal, DS.s4)
            .padding(.vertical, DS.s3)
            .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
            .background(selected ? Theme.selectedBg : Color.clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(TactilePressStyle(cornerRadius: 0))
        .accessibilityLabel(label)
        .accessibilityValue(value ?? "")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func abbreviate(_ path: String, home: String?) -> String {
        guard let home, path == home || path.hasPrefix(home + "/") else { return path }
        return "~" + path.dropFirst(home.count)
    }
}
