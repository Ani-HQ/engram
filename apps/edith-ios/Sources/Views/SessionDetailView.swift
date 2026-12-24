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
            case .diff, .resolution:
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
                        TerminalView(screen: session.screen, recovering: session.awaitingSnapshot)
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
                            QuickKeys(session: session)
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
        .refreshable { await model.refresh() }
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

private struct QuickKeys: View {
    let session: LiveSession
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var relay: EdithRelaySession
    private let keys = [
        ("Ctrl-C", "\u{03}"), ("Tab", "\t"), ("Esc", "\u{1b}"),
        ("Up", "\u{1b}[A"), ("Down", "\u{1b}[B"), ("Enter", "\r")
    ]
    private var writable: Bool { relay.permits(.pty(Data()), in: session) }

    var body: some View {
        VStack(spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: DS.s2) {
                    ForEach(keys, id: \.0) { label, value in
                        Button {
                            Task { await model.send(.pty(Data(value.utf8)), to: session) }
                        } label: {
                            Text(label)
                                .font(Theme.mono.weight(.medium))
                                .foregroundStyle(writable ? Theme.ink : Theme.muted)
                                .padding(.horizontal, DS.s3)
                                .frame(minWidth: DS.minTap, minHeight: DS.minTap)
                                .contentShape(RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
                        }
                        .buttonStyle(KeycapButtonStyle(writable: writable))
                    }
                }
                .padding(.horizontal, DS.s4)
                .padding(.top, DS.s2)
                .padding(.bottom, writable ? DS.s1 : DS.s2)
            }
            .disabled(!writable)

            if writable {
                SteerBar(title: "Type in terminal", enabled: true, terminal: true) { text in
                    await model.send(.pty(Data(text.utf8)), to: session)
                }
            } else {
                HStack(spacing: DS.s2) {
                    Glyph("lock", size: DS.iconSM)
                        .foregroundStyle(Theme.muted)
                    Text("Read-only terminal. Your Mac hasn’t granted keyboard access.")
                        .font(Theme.meta)
                        .foregroundStyle(Theme.muted)
                }
                .padding(.horizontal, DS.s4)
                .padding(.bottom, DS.s3)
            }
        }
    }
}

private struct KeycapButtonStyle: ButtonStyle {
    let writable: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let pressed = configuration.isPressed && writable
        configuration.label
            .background(
                writable ? (pressed ? Theme.pressBg : Theme.surface) : Theme.surfaceInset,
                in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
            )
            .overlay {
                RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                    .strokeBorder(
                        writable ? (pressed ? Theme.hairlineStrong : Theme.line) : Theme.lineSoft,
                        lineWidth: DS.hairline
                    )
            }
            .tactilePress(isPressed: pressed)
            .animation(reduceMotion ? nil : DS.fast, value: pressed)
    }
}

private struct TerminalView: View {
    let screen: TerminalScreen
    let recovering: Bool

    var body: some View {
        SurfaceCard(
            background: Theme.surface,
            borderColor: Theme.line,
            cornerRadius: DS.rPanel,
            padding: DS.s3
        ) {
            VStack(alignment: .leading, spacing: DS.s3) {
                HStack(spacing: DS.s2) {
                    Glyph("terminal", size: DS.iconSM)
                        .foregroundStyle(Theme.muted)
                    Text("Terminal")
                        .font(Theme.meta.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                    Spacer(minLength: DS.s2)
                    if let revision = screen.revision {
                        Text("\(screen.cols)×\(screen.lines.count)")
                            .font(Theme.monoSmall)
                            .foregroundStyle(Theme.muted)
                        Text("rev \(String(revision))")
                            .font(Theme.monoSmall)
                            .foregroundStyle(Theme.muted)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Theme.sunken, in: RoundedRectangle(cornerRadius: DS.rChip, style: .continuous))
                    }
                }

                if screen.revision != nil {
                    ScrollView(.horizontal, showsIndicators: true) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(screen.lines.indices, id: \.self) { row in
                                Text(line(row)).fixedSize()
                            }
                        }
                        .font(Theme.mono)
                        .foregroundStyle(Theme.ink)
                        .textSelection(.enabled)
                        .padding(DS.s3)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.sunken, in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                            .strokeBorder(Theme.lineSoft, lineWidth: DS.hairline)
                    }
                    .accessibilityLabel("Terminal screen")
                } else if !recovering {
                    Text("Waiting for terminal output…")
                        .font(Theme.secondary)
                        .foregroundStyle(Theme.muted)
                        .padding(DS.s3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.sunken, in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                                .strokeBorder(Theme.lineSoft, lineWidth: DS.hairline)
                        }
                }

                if recovering {
                    InlineLoader("Refreshing terminal…")
                }
            }
        }
    }

    private func line(_ row: Int) -> AttributedString {
        let value = screen.lines[row]
        guard row == screen.cursorRow else { return AttributedString(value.isEmpty ? " " : value) }
        let padded = value + String(repeating: " ", count: max(0, screen.cursorCol + 1 - value.count))
        let column = padded.index(padded.startIndex, offsetBy: screen.cursorCol)
        var cursor = AttributedString(String(padded[column]))
        cursor.backgroundColor = Theme.accent
        cursor.foregroundColor = Theme.accentInk
        return AttributedString(String(padded[..<column])) + cursor +
            AttributedString(String(padded[padded.index(after: column)...]))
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
