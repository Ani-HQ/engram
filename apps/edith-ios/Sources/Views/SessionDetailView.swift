import SwiftUI
import UIKit

struct SessionDetailView: View {
    let id: String
    let epoch: UInt64
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var relay: EdithRelaySession
    @State private var confirmInterrupt = false

    private var session: LiveSession? {
        relay.sessions.first { $0.id == id && $0.epoch == epoch }
    }

    private func statusTone(for session: LiveSession) -> StatusTone {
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

    private func visibleOutput(for session: LiveSession) -> [LiveSession.Entry] {
        let activePrefixes = Set(
            session.gates
                .filter { !$0.submitted && $0.expiresAt > .now }
                .compactMap { $0.parsedSummary.prefix?.lowercased() }
        )
        return session.output.filter { entry in
            switch entry.kind {
            case .diff, .resolution, .terminal:
                return true
            case .text:
                let trimmed = entry.text.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { return false }
                return !activePrefixes.contains(trimmed.lowercased())
            }
        }
    }

    private func isCodeLike(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.hasPrefix("$ ") || trimmed.hasPrefix("{") || trimmed.hasPrefix("diff --git")
    }

    private func sessionSubtitle(for session: LiveSession) -> String? {
        let repo = session.gates.compactMap(\.shortRepoName).first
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
                Text("This sends an interrupt signal to the running agent on your Mac.")
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if let session, session.tier == "LivePty" || session.tier == "NativeRpc" {
                    VStack(spacing: 0) {
                        InsetDivider(color: Theme.line)
                        Group {
                            if session.tier == "LivePty" {
                                TerminalControls(session: session)
                            } else if session.tier == "NativeRpc" {
                                SteerBar(title: "Send instructions", enabled: relay.permits(.steer(""), in: session)) { text in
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
        let sessionRequests = model.requests.filter {
            $0.sessionId == id && $0.host == model.activeHost?.hostID
        }
        return VStack(alignment: .leading, spacing: DS.s3) {
            identityHeader(session)
            if !session.taint.isEmpty {
                Notice(text: "Untrusted input · \(session.taint)", icon: "triangle-alert", tone: .warning)
            }
            if !session.gates.isEmpty || !sessionRequests.isEmpty {
                ScrollView {
                    VStack(spacing: DS.s3) {
                        ForEach(session.gates) { gate in GateReview(session: session, gate: gate) }
                        ForEach(sessionRequests) { request in NativeReview(request: request).id(request.id) }
                    }
                }
                .frame(maxHeight: 280)
            }
            LiveTerminalPanel(session: session)
        }
        .padding(.horizontal, DS.s4)
        .padding(.top, DS.s3)
        .padding(.bottom, DS.s2)
        .edithContentWidth()
    }

    private var scrollLayout: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DS.s5) {
                if let session {
                    let entries = visibleOutput(for: session)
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

                    if entries.isEmpty && session.gates.isEmpty && sessionRequests.isEmpty &&
                        session.screen.revision == nil && session.tier != "LivePty" {
                        EmptyStateCard(
                            glyph: "terminal",
                            title: "No output yet",
                            message: "Activity, diffs, and approval requests from this session will appear here.",
                            centered: true
                        )
                    }

                    if !entries.isEmpty {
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
                        HStack(alignment: .top, spacing: DS.s2) {
                            Glyph("eye", size: DS.iconSM)
                                .foregroundStyle(Theme.muted)
                                .padding(.top, 2)
                            Text("This session is read-only. Respond in the agent on your Mac.")
                                .font(Theme.secondary)
                                .foregroundStyle(Theme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.horizontal, DS.s1)
                    }
                } else {
                    EmptyStateCard(
                        glyph: "terminal",
                        title: "Session disconnected",
                        message: "This session is no longer connected. Return to Sessions to see the latest activity.",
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
        let tone = statusTone(for: session)
        let isRunning = tone == .accent && session.statusText == "Running"
        let provenanceIcon = session.tier == "ObservedHook" ? "eye" : "terminal"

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
                RichInlineText(entry.text)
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

private struct DiffView: View {
    let patch: String
    @State private var copied = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var lines: [String] { patch.components(separatedBy: "\n") }
    private var addedCount: Int { lines.filter { $0.hasPrefix("+") && !$0.hasPrefix("+++") }.count }
    private var removedCount: Int { lines.filter { $0.hasPrefix("-") && !$0.hasPrefix("---") }.count }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: DS.s2) {
                Text("diff")
                    .font(Theme.monoSmall)
                    .foregroundStyle(Theme.muted)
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
                Button(action: copyPatch) {
                    HStack(spacing: 4) {
                        if copied {
                            Glyph("check", size: 12)
                                .foregroundStyle(Theme.success)
                        }
                        Text(copied ? "Copied" : "Copy")
                            .font(Theme.micro)
                            .foregroundStyle(copied ? Theme.success : Theme.muted)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: DS.rChip, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: DS.rChip, style: .continuous)
                            .strokeBorder(Theme.line, lineWidth: DS.hairline)
                    }
                    .frame(minWidth: DS.minTap, minHeight: DS.minTap, alignment: .trailing)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copied ? "Copied diff to clipboard" : "Copy diff")
            }
            .padding(.horizontal, DS.s3)

            InsetDivider(color: Theme.line)

            ScrollView(.horizontal, showsIndicators: true) {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                        let isAdded = line.hasPrefix("+") && !line.hasPrefix("+++")
                        let isRemoved = line.hasPrefix("-") && !line.hasPrefix("---")
                        let color = isAdded ? Theme.success : isRemoved ? Theme.danger : Theme.ink
                        let barColor = isAdded ? Theme.success.opacity(0.65) : isRemoved ? Theme.danger.opacity(0.65) : Color.clear
                        Text(line.isEmpty ? " " : line)
                            .foregroundStyle(color)
                            .padding(.leading, DS.s3)
                            .padding(.trailing, DS.s3)
                            .padding(.vertical, 1)
                            .frame(maxWidth: .infinity, alignment: .leading)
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
        .overlay {
            RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                .strokeBorder(Theme.lineSoft, lineWidth: DS.hairline)
        }
    }

    private func copyPatch() {
        UIPasteboard.general.string = patch
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        if reduceMotion {
            copied = true
        } else {
            withAnimation(DS.springContent) { copied = true }
        }
        Task {
            try? await Task.sleep(for: .seconds(1.8))
            if reduceMotion {
                copied = false
            } else {
                withAnimation(DS.fast) { copied = false }
            }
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
            onViewport: { size in
                viewport = size
                fit()
            },
            onReachTop: pageOlder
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
        .onChange(of: relay.caps) { fit() }
        .onChange(of: relay.connectionGeneration) { fit() }
        .onChange(of: dynamicTypeSize) { fit() }
        .onDisappear { resize.cancel() }
    }

    private func fit() {
        resize.update(viewport: viewport, metrics: .resolve(dynamicTypeSize.uiCategory), key: key, enabled: canResize)
    }

    /// Only after a Style frame proved the host speaks msg_type 8; at most one
    /// request per second. Losing a page is harmless.
    private func pageOlder() {
        let now = ContinuousClock.now
        let history = session.screen.history
        guard history.canPageOlder, lastPage.duration(to: now) > .seconds(1),
              relay.permits(.requestScrollback(beforeSeq: history.oldestSeq, limit: 100), in: session) else { return }
        lastPage = now
        let target = session
        Task { try? await relay.send(.requestScrollback(beforeSeq: history.oldestSeq, limit: 100), to: target) }
    }
}
