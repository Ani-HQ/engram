import SwiftUI
import UIKit

struct SessionDetailView: View {
    enum TerminalPane: Hashable {
        case surface
        case terminal
    }

    let id: String
    let epoch: UInt64
    var initialTerminalPane: TerminalPane? = nil
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var relay: EdithRelaySession
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var confirmInterrupt = false
    @State private var showingReviews = false
    @State private var terminalPane: TerminalPane?
    @State private var hasAutoSelectedSurface = false

    private var session: LiveSession? {
        relay.sessions.first { $0.id == id && $0.epoch == epoch }
    }

    private func activeTerminalPane(for session: LiveSession) -> TerminalPane {
        guard !session.surfaces.isEmpty else { return .terminal }
        return terminalPane ?? initialTerminalPane ?? .surface
    }

    private func canInteract(with surface: SurfaceDoc, in session: LiveSession) -> Bool {
        guard !session.readOnly,
              session.status != "Exited",
              relay.state == .connected,
              relay.caps.contains(.steer),
              let firstAction = surface.actions.first else {
            return !session.readOnly && session.status != "Exited" && relay.state == .connected && relay.caps.contains(.steer)
        }
        return relay.permits(
            .surfaceInteract(surfaceID: surface.surfaceID, rev: surface.rev, actionID: firstAction.id, selectedIDs: [], note: nil),
            in: session
        )
    }

    private static let internalEventTags: Set<String> = [
        "liveprocess",
        "preinvocation",
        "posttooluse",
        "posttoolusefailure",
        "pretooluse",
        "sessionstart",
        "sessionend",
        "idebridge",
        "stop",
        "userpromptsubmit",
        "notification",
        "subagentstop"
    ]

    private func visibleOutput(for session: LiveSession) -> [LiveSession.Entry] {
        let activePrefixes = Set(
            session.gates
                .filter { !$0.submitted && $0.expiresAt > .now }
                .compactMap { $0.parsedSummary.prefix?.lowercased() }
        )
        var filtered: [LiveSession.Entry] = []
        var lastTextNormalized: String?
        for entry in session.output {
            switch entry.kind {
            case .diff, .resolution, .terminal:
                lastTextNormalized = nil
                filtered.append(entry)
            case .text:
                let trimmed = entry.text.trimmingCharacters(in: .whitespacesAndNewlines)
                let normalized = trimmed.lowercased()
                if trimmed.isEmpty
                    || Self.internalEventTags.contains(normalized)
                    || activePrefixes.contains(normalized)
                    || lastTextNormalized == normalized
                {
                    continue
                }
                lastTextNormalized = normalized
                filtered.append(entry)
            }
        }
        return filtered
    }

    private func isCodeLike(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.hasPrefix("$ ") || trimmed.hasPrefix("{") || trimmed.hasPrefix("diff --git")
    }

    private func sessionSubtitle(for session: LiveSession) -> String? {
        let repo = session.repo ?? session.gates.compactMap(\.shortRepoName).first
        let parts = [model.activeHost?.hostID, repo]
            .compactMap { value -> String? in
                guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                    return nil
                }
                return trimmed
            }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    var body: some View {
        content
            .background(Theme.paper)
            .foregroundStyle(Theme.ink)
            .navigationTitle(session?.displayTitle ?? id)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let session, relay.permits(.interrupt, in: session) {
                    Button("Interrupt", role: .destructive) {
                        confirmInterrupt = true
                    }
                    .tint(Theme.danger)
                }
            }
            .confirmationDialog(
                "Interrupt this session?",
                isPresented: $confirmInterrupt,
                titleVisibility: .visible
            ) {
                if let session {
                    Button("Interrupt session", role: .destructive) {
                        Task { await model.send(.interrupt, to: session) }
                    }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Interrupts the running agent on your Mac.")
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if let session, session.tier == "LivePty" || session.tier == "NativeRpc" {
                    let showTerminalControls = session.tier == "LivePty" && activeTerminalPane(for: session) == .terminal
                    let showSteerBar = session.tier == "NativeRpc"
                    if showTerminalControls || showSteerBar {
                        VStack(spacing: 0) {
                            InsetDivider(color: Theme.line)
                            Group {
                                if showTerminalControls {
                                    TerminalControls(session: session)
                                } else if showSteerBar {
                                    let draftKey = model.composerDraftKey(sessionID: session.id, epoch: session.epoch)
                                    SteerBar(
                                        title: "Send instructions",
                                        enabled: relay.permits(.steer(""), in: session),
                                        externalDraft: Binding(
                                            get: { model.composerDraft(for: draftKey) },
                                            set: { model.setComposerDraft($0, for: draftKey) }
                                        )
                                    ) { text in
                                        await model.send(.steer(text), to: session)
                                    }
                                }
                            }
                            .edithContentWidth()
                        }
                        .background(.regularMaterial)
                    }
                }
            }
    }

    @ViewBuilder
    private var content: some View {
        if let session, session.tier == "LivePty" {
            terminalLayout(session)
        } else {
            scrollLayout.refreshable { await model.refresh() }
        }
    }

    /// Full-height terminal: no outer scroll view, so the terminal's own
    /// scrolling never fights a parent.
    private func terminalLayout(_ session: LiveSession) -> some View {
        let activeGates = session.gates.filter { !$0.submitted && $0.expiresAt > .now }
        let sessionRequests = model.requests.filter {
            $0.sessionId == id && $0.host == model.activeHost?.hostID && $0.needsReview
        }
        let reviewCount = activeGates.count + sessionRequests.count
        let firstHeadline = activeGates.first?.parsedSummary.body ?? sessionRequests.first?.displayHeadline ?? "Review request"
        let hasSurfaces = !session.surfaces.isEmpty
        let pane = activeTerminalPane(for: session)

        return VStack(alignment: .leading, spacing: DS.s3) {
            compactTerminalStrip(session)
            if hasSurfaces {
                EdithSegmented(
                    selection: Binding(
                        get: { activeTerminalPane(for: session) },
                        set: { terminalPane = $0 }
                    ),
                    options: [
                        EdithSegmentedOption(
                            value: .surface,
                            label: session.surfaces.count > 1 ? "Surface (\(session.surfaces.count))" : "Surface"
                        ),
                        EdithSegmentedOption(value: .terminal, label: "Terminal")
                    ]
                )
            }
            if !session.taint.isEmpty {
                Notice(text: "Untrusted input · \(session.taint)", icon: "triangle-alert", tone: .warning)
            }
            if reviewCount > 0 {
                Button { showingReviews = true } label: {
                    HStack(spacing: DS.s3) {
                        IconTile("inbox", size: DS.markSM, tone: .warning, iconSize: DS.iconSM)
                        VStack(alignment: .leading, spacing: DS.s0_5) {
                            Text(reviewCount == 1 ? "Request to review" : "\(reviewCount) requests to review")
                                .font(Theme.rowTitle)
                                .foregroundStyle(Theme.ink)
                            Text(MarkdownBlockParser.previewAttributed(firstHeadline, font: Theme.meta, color: Theme.muted))
                                .font(Theme.meta)
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                        }
                        Spacer(minLength: DS.s2)
                        Glyph("chevron-right", size: DS.iconSM)
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.horizontal, DS.s4)
                    .padding(.vertical, DS.s2)
                    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: DS.rPanel, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: DS.rPanel, style: .continuous)
                            .strokeBorder(Theme.warning.opacity(0.35), lineWidth: DS.borderWidth)
                    }
                    .contentShape(RoundedRectangle(cornerRadius: DS.rPanel, style: .continuous))
                }
                .buttonStyle(TactilePressStyle(cornerRadius: DS.rPanel))
                .sheet(isPresented: $showingReviews) {
                    NavigationStack {
                        ScrollView {
                            VStack(spacing: DS.s4) {
                                ForEach(activeGates) { gate in GateReview(session: session, gate: gate) }
                                ForEach(sessionRequests) { request in NativeReview(request: request).id(request.id) }
                            }
                            .padding(.horizontal, DS.s5)
                            .padding(.vertical, DS.s4)
                            .edithContentWidth()
                        }
                        .background(Theme.paper)
                        .navigationTitle("Review")
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Done") { showingReviews = false }
                            }
                        }
                    }
                    .tint(Theme.accent)
                }
            }
            if hasSurfaces && pane == .surface {
                ScrollView {
                    VStack(alignment: .leading, spacing: DS.s4) {
                        ForEach(session.surfaces) { surface in
                            surfaceCard(surface, in: session)
                        }
                    }
                    .padding(.bottom, DS.s4)
                }
                .frame(maxHeight: .infinity)
            } else {
                LiveTerminalPanel(session: session)
            }
        }
        .padding(.horizontal, DS.s3)
        .padding(.top, DS.s2)
        .padding(.bottom, DS.s2)
        .edithContentWidth()
        .onChange(of: hasSurfaces) { oldValue, newValue in
            if !oldValue && newValue && !hasAutoSelectedSurface && initialTerminalPane == nil {
                hasAutoSelectedSurface = true
                terminalPane = .surface
            } else if !newValue {
                terminalPane = nil
            }
        }
    }

    private func surfaceCard(_ surface: SurfaceDoc, in session: LiveSession) -> some View {
        SurfaceView(
            doc: surface,
            canInteract: canInteract(with: surface, in: session)
        ) { action, selectedIDs, note in
            await model.send(
                .surfaceInteract(
                    surfaceID: surface.surfaceID,
                    rev: surface.rev,
                    actionID: action.id,
                    selectedIDs: selectedIDs,
                    note: note
                ),
                to: session
            )
        }
    }

    private func compactTerminalStrip(_ session: LiveSession) -> some View {
        let tone = session.statusTone
        let isRunning = tone == .accent && session.statusText == "Running"
        let isReadOnly = !relay.permits(.pty(Data()), in: session)

        return Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: DS.s1) {
                    StatusPill(label: session.statusText, tone: tone, dot: true, pulsing: isRunning, compact: true)
                    StatusPill(label: session.tierName, tone: .neutral, icon: "terminal", dot: false, compact: true)
                    if isReadOnly {
                        StatusPill(label: "Read-only", tone: .neutral, icon: "eye", dot: false, compact: true)
                    }
                    if let subtitle = sessionSubtitle(for: session) {
                        Text(subtitle)
                            .font(Theme.meta)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(2)
                            .truncationMode(.middle)
                    }
                }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: DS.s2) {
                        StatusPill(label: session.statusText, tone: tone, dot: true, pulsing: isRunning, compact: true)
                        StatusPill(label: session.tierName, tone: .neutral, icon: "terminal", dot: false, compact: true)
                        if isReadOnly {
                            StatusPill(label: "Read-only", tone: .neutral, icon: "eye", dot: false, compact: true)
                        }
                        Spacer(minLength: DS.s1)
                        if let subtitle = sessionSubtitle(for: session) {
                            Text(subtitle)
                                .font(Theme.meta)
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                    }
                    VStack(alignment: .leading, spacing: DS.s1) {
                        HStack(spacing: DS.s2) {
                            StatusPill(label: session.statusText, tone: tone, dot: true, pulsing: isRunning, compact: true)
                            StatusPill(label: session.tierName, tone: .neutral, icon: "terminal", dot: false, compact: true)
                        }
                        HStack(spacing: DS.s2) {
                            if isReadOnly {
                                StatusPill(label: "Read-only", tone: .neutral, icon: "eye", dot: false, compact: true)
                            }
                            if let subtitle = sessionSubtitle(for: session) {
                                Text(subtitle)
                                    .font(Theme.meta)
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }
                    }
                }
            }
        }
        .frame(minHeight: 28)
        .padding(.horizontal, DS.s1)
    }

    private var scrollLayout: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DS.s5) {
                if let session {
                    let entries = visibleOutput(for: session)
                    let showsTranscript = session.tier != "LivePty" && !session.transcript.isEmpty
                    let sessionRequests = model.requests.filter {
                        $0.sessionId == id && $0.host == model.activeHost?.hostID
                    }

                    identityHeader(session)

                    if !session.taint.isEmpty {
                        Notice(
                            text: "Untrusted input · \(session.taint)",
                            icon: "triangle-alert",
                            tone: .warning
                        )
                    }

                    ForEach(session.gates) { gate in
                        GateReview(session: session, gate: gate)
                    }

                    ForEach(sessionRequests) { request in
                        NativeReview(request: request).id(request.id)
                    }

                    if session.tier == "LivePty" || session.screen.revision != nil {
                        TerminalView(screen: session.screen, recovering: session.awaitingSnapshot, cursor: .hidden)
                            .frame(height: 320)
                    }

                    if !showsTranscript && session.surfaces.isEmpty && entries.isEmpty && session.gates.isEmpty && sessionRequests.isEmpty &&
                        session.screen.revision == nil && session.tier != "LivePty" {
                        EmptyStateCard(
                            glyph: "terminal",
                            title: "No output yet",
                            message: "Output, diffs and approvals appear here.",
                            centered: true
                        )
                    }

                    if !session.surfaces.isEmpty {
                        VStack(alignment: .leading, spacing: DS.s3) {
                            ForEach(session.surfaces) { surface in
                                surfaceCard(surface, in: session)
                            }
                        }
                    }

                    if showsTranscript {
                        let resolutions = entries.filter { $0.kind == .resolution }
                        VStack(alignment: .leading, spacing: DS.s2) {
                            SectionHeader("Transcript", count: session.transcript.count, uppercase: true)
                            TranscriptView(
                                items: session.transcript,
                                presentations: model.messagePresentations,
                                onAppearItem: { item in
                                    model.requestPresentationIfNeeded(for: item, runtime: session.label)
                                }
                            )
                        }
                        if !resolutions.isEmpty {
                            VStack(alignment: .leading, spacing: DS.s2) {
                                SectionHeader("Decisions", count: resolutions.count, uppercase: true)
                                GroupedListCard {
                                    ForEach(Array(resolutions.enumerated()), id: \.element.id) { index, entry in
                                        if index > 0 {
                                            InsetDivider(inset: DS.s4)
                                        }
                                        activityRow(entry)
                                            .padding(DS.s4)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                    }
                                }
                            }
                        }
                    } else if !entries.isEmpty {
                        VStack(alignment: .leading, spacing: DS.s2) {
                            SectionHeader("Activity", count: entries.count, uppercase: true)
                            GroupedListCard {
                                ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                                    if index > 0 {
                                        InsetDivider(inset: DS.s4)
                                    }
                                    activityRow(entry)
                                        .padding(DS.s4)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                        }
                    }

                    if session.tier == "ObservedHook" {
                        HStack(alignment: .center, spacing: DS.s2) {
                            StatusPill(label: "Read-only", tone: .neutral, icon: "eye", dot: false, compact: true)
                            Text("Respond in the agent on your Mac.")
                                .font(Theme.secondary)
                                .foregroundStyle(Theme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.horizontal, DS.s1)
                    }
                } else if relay.state == .connecting || relay.state == .retrying {
                    EmptyStateCard(
                        glyph: "link",
                        title: "Reconnecting to your Mac…",
                        message: "Sessions return once the connection resumes.",
                        centered: true,
                        isLoading: true
                    )
                } else {
                    EmptyStateCard(
                        glyph: "terminal",
                        title: "Session disconnected",
                        message: "Return to Sessions for the latest activity.",
                        actionTitle: "Back to Sessions",
                        action: { model.path.removeAll() },
                        centered: true
                    )
                }
            }
            .padding(.horizontal, DS.s5)
            .padding(.vertical, DS.s4)
            .edithContentWidth()
        }
    }

    private func identityHeader(_ session: LiveSession) -> some View {
        let tone = session.statusTone
        let isRunning = tone == .accent && session.statusText == "Running"
        let provenanceIcon = session.tier == "ObservedHook" ? "eye" : "terminal"
        let showReadOnly = session.tier == "LivePty" && !relay.permits(.pty(Data()), in: session)

        return SurfaceCard(
            background: Theme.surface,
            borderColor: Theme.line,
            cornerRadius: DS.rPanel,
            padding: DS.s4
        ) {
            VStack(alignment: .leading, spacing: DS.s3) {
                HStack(alignment: .center, spacing: DS.s3) {
                    BrandMark(
                        name: session.displayTitle,
                        size: 32,
                        fallbackGlyph: provenanceIcon
                    )
                    VStack(alignment: .leading, spacing: DS.s0_5) {
                        Text(session.displayTitle)
                            .font(Theme.cardTitle)
                            .foregroundStyle(Theme.ink)
                            .lineLimit(2)
                        if let subtitle = sessionSubtitle(for: session) {
                            Text(subtitle)
                                .font(Theme.meta)
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 0)
                }

                ViewThatFits(in: .horizontal) {
                    HStack(spacing: DS.s2) {
                        StatusPill(
                            label: session.statusText,
                            tone: tone,
                            dot: true,
                            pulsing: isRunning,
                            compact: true
                        )
                        StatusPill(
                            label: session.tierName,
                            tone: .neutral,
                            icon: provenanceIcon,
                            dot: false,
                            compact: true
                        )
                        if showReadOnly {
                            StatusPill(label: "Read-only", tone: .neutral, icon: "eye", dot: false, compact: true)
                        }
                    }
                    VStack(alignment: .leading, spacing: DS.s2) {
                        StatusPill(
                            label: session.statusText,
                            tone: tone,
                            dot: true,
                            pulsing: isRunning,
                            compact: true
                        )
                        StatusPill(
                            label: session.tierName,
                            tone: .neutral,
                            icon: provenanceIcon,
                            dot: false,
                            compact: true
                        )
                        if showReadOnly {
                            StatusPill(label: "Read-only", tone: .neutral, icon: "eye", dot: false, compact: true)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func activityRow(_ entry: LiveSession.Entry) -> some View {
        switch entry.kind {
        case .diff:
            DiffView(patch: entry.text)
        case .text:
            if isCodeLike(entry.text) {
                CodeBlock(text: entry.text, copyable: true, maxHeight: 280, inset: true)
            } else {
                RichMarkdownView(entry.text, compact: false)
            }
        case .terminal:
            // Raw PTY output is never interpreted as Markdown.
            CodeBlock(text: entry.text, copyable: true, maxHeight: 280, inset: true)
        case .resolution:
            HStack(alignment: .firstTextBaseline, spacing: DS.s2) {
                Glyph("circle-check", size: DS.iconMD)
                    .foregroundStyle(Theme.success)
                Text(entry.text)
                    .font(Theme.secondary.weight(.medium))
                    .foregroundStyle(Theme.success)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .combine)
        }
    }
}

struct DiffView: View {
    let patch: String
    var title: String? = nil
    var additionsOverride: Int? = nil
    var deletionsOverride: Int? = nil

    private var lines: [String] { patch.components(separatedBy: "\n") }
    private var addedCount: Int { additionsOverride ?? lines.filter { $0.hasPrefix("+") && !$0.hasPrefix("+++") }.count }
    private var removedCount: Int { deletionsOverride ?? lines.filter { $0.hasPrefix("-") && !$0.hasPrefix("---") }.count }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: DS.s2) {
                Glyph("file-text", size: 12)
                    .foregroundStyle(Theme.muted)
                Text(title ?? "diff")
                    .font(Theme.monoSmall)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if addedCount > 0 {
                    Text("+\(addedCount)")
                        .font(Theme.monoSmall.weight(.medium))
                        .foregroundStyle(Theme.success)
                }
                if removedCount > 0 {
                    Text("−\(removedCount)")
                        .font(Theme.monoSmall.weight(.medium))
                        .foregroundStyle(Theme.danger)
                }
                Spacer(minLength: DS.s2)
                CopyChip(text: patch, accessibilityLabel: "Copy diff")
            }
            .padding(.horizontal, DS.s3)

            InsetDivider(color: Theme.line)

            ScrollView(.horizontal, showsIndicators: true) {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                        let isAdded = line.hasPrefix("+") && !line.hasPrefix("+++")
                        let isRemoved = line.hasPrefix("-") && !line.hasPrefix("---")
                        let color = isAdded ? Theme.success : isRemoved ? Theme.danger : Theme.ink
                        let rowBg = isAdded ? Theme.successTint : isRemoved ? Theme.dangerTint : Color.clear
                        let barColor = isAdded ? Theme.success.opacity(0.65) : isRemoved ? Theme.danger.opacity(0.65) : Color.clear
                        Text(line.isEmpty ? " " : line)
                            .foregroundStyle(color)
                            .padding(.leading, DS.s3)
                            .padding(.trailing, DS.s3)
                            .padding(.vertical, 1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(rowBg)
                            .overlay(alignment: .leading) {
                                Rectangle()
                                    .fill(barColor)
                                    .frame(width: 2)
                                    .accessibilityHidden(true)
                            }
                            .accessibilityLabel((isAdded ? "Added " : isRemoved ? "Removed " : "") + line)
                    }
                }
                .font(Theme.mono)
                .textSelection(.enabled)
                .padding(.vertical, DS.s2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.sunken, in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                .strokeBorder(Theme.lineSoft, lineWidth: DS.hairline)
        }
    }
}

/// Live terminal wired to the relay: fits the host PTY to the viewport,
/// pages older scrollback on demand and reflects read-only/size-lock states.
private struct LiveTerminalPanel: View {
    let session: LiveSession
    @EnvironmentObject private var relay: EdithRelaySession
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @StateObject private var resize = TerminalResizeCoordinator()
    @State private var viewport: CGSize = .zero
    @State private var lastPage = ContinuousClock.now - .seconds(10)
    @State private var scrollbackState: TerminalScrollbackState = .idle
    @State private var scrollbackTimeout: Task<Void, Never>?
    @State private var requestedResponseCount: UInt64?

    private var key: String { "\(session.id):\(session.epoch):\(relay.connectionGeneration)" }
    private var canResize: Bool { relay.permits(.resize(cols: 80, rows: 24), in: session) }

    private var cursor: TerminalCursorStyle {
        if session.awaitingSnapshot || session.status == "Exited" || relay.state != .connected { return .hidden }
        return relay.permits(.pty(Data()), in: session) ? .writable : .readOnly
    }

    var body: some View {
        TerminalView(
            screen: session.screen,
            recovering: session.awaitingSnapshot,
            cursor: cursor,
            sizeLocked: resize.sizeLocked,
            resizeUnconfirmed: resize.resizeUnconfirmed,
            resizeSendFailed: resize.resizeStatus == .sendFailed,
            scrollbackState: session.screen.history.exhausted ? .exhausted : scrollbackState,
            onViewport: { size in
                viewport = size
                fit()
            },
            onReachTop: { pageOlder(force: false) },
            onRetryScrollback: { pageOlder(force: true) }
        )
        .frame(maxHeight: .infinity)
        .onAppear {
            let target = session
            resize.send = { [weak relay] grid in
                guard let relay else { return false }
                do {
                    try await relay.send(.resize(cols: grid.cols, rows: grid.rows), to: target)
                    return true
                } catch {
                    return false
                }
            }
            if session.screen.revision != nil {
                resize.hostReported(cols: session.screen.cols, rows: session.screen.rows)
            }
        }
        .onChange(of: session.screen.revision) {
            resize.hostReported(cols: session.screen.cols, rows: session.screen.rows)
        }
        .onChange(of: session.screen.history.scrollbackResponseCount) { _, nextCount in
            if let requested = requestedResponseCount, nextCount != requested {
                scrollbackTimeout?.cancel()
                scrollbackTimeout = nil
                requestedResponseCount = nil
                scrollbackState = session.screen.history.exhausted ? .exhausted : .idle
            }
        }
        .onChange(of: relay.caps) { fit() }
        .onChange(of: relay.connectionGeneration) { fit() }
        .onChange(of: dynamicTypeSize) { fit() }
        .onDisappear {
            resize.cancel()
            scrollbackTimeout?.cancel()
            scrollbackTimeout = nil
        }
    }

    private func fit() {
        resize.update(viewport: viewport, metrics: .resolve(dynamicTypeSize.uiCategory), key: key, enabled: canResize)
    }

    /// Only after a Style frame proved the host speaks msg_type 8; at most one
    /// request per second. Tracks explicit loading/failed/exhausted state.
    private func pageOlder(force: Bool) {
        let now = ContinuousClock.now
        let history = session.screen.history
        guard !history.exhausted else {
            scrollbackState = .exhausted
            return
        }
        guard history.canPageOlder, scrollbackState != .loading,
              force || lastPage.duration(to: now) > .seconds(1) else { return }
        guard relay.permits(.requestScrollback(beforeSeq: history.oldestSeq, limit: 100), in: session) else {
            scrollbackState = .failed("Earlier output unavailable right now.")
            return
        }
        lastPage = now
        let startCount = history.scrollbackResponseCount
        requestedResponseCount = startCount
        scrollbackState = .loading
        let target = session
        scrollbackTimeout?.cancel()
        scrollbackTimeout = Task {
            try? await Task.sleep(for: .seconds(6))
            guard !Task.isCancelled, scrollbackState == .loading,
                  session.screen.history.scrollbackResponseCount == startCount else { return }
            scrollbackState = .failed("Timed out loading earlier output.")
            requestedResponseCount = nil
        }
        Task {
            do {
                try await relay.send(.requestScrollback(beforeSeq: history.oldestSeq, limit: 100), to: target)
            } catch {
                scrollbackTimeout?.cancel()
                scrollbackTimeout = nil
                requestedResponseCount = nil
                scrollbackState = .failed("Couldn’t load earlier output.")
            }
        }
    }
}
