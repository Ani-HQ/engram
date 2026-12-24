import SwiftUI

struct SessionDetailView: View {
    let id: String
    let epoch: UInt64
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var relay: EdithRelaySession

    private var session: LiveSession? {
        relay.sessions.first { $0.id == id && $0.epoch == epoch }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if let session {
                    HStack {
                        Text(session.tierName)
                        Spacer()
                        Text(session.statusText)
                    }
                    .font(.subheadline.weight(.medium)).foregroundStyle(Theme.muted)
                    if !session.taint.isEmpty {
                        Notice(text: "Untrusted input · \(session.taint)", icon: "triangle-alert")
                    }
                    ForEach(session.gates) { gate in
                        GateReview(session: session, gate: gate)
                    }
                    ForEach(model.requests.filter { $0.sessionId == id && $0.host == model.activeHost?.hostID }) { request in
                        NativeReview(request: request).id(request.id)
                    }
                    if session.tier == "LivePty" || session.screen.revision != nil {
                        TerminalView(screen: session.screen, recovering: session.awaitingSnapshot)
                    }
                    if session.output.isEmpty && session.screen.revision == nil && session.tier != "LivePty" {
                        Text("No output yet").foregroundStyle(Theme.muted).panel(Theme.sunken)
                    }
                    ForEach(session.output) { entry in
                        switch entry.kind {
                        case .diff: DiffView(patch: entry.text)
                        case .text: Text(entry.text).font(Theme.mono).textSelection(.enabled)
                        case .resolution:
                            Label { Text(entry.text) } icon: { Glyph("circle-check", size: 18) }
                                .foregroundStyle(Theme.success).font(.callout)
                        }
                    }
                    if session.tier == "ObservedHook" {
                        Text("This session is read-only. Respond in the agent on your Mac.")
                            .font(.callout).foregroundStyle(Theme.muted)
                    }
                } else {
                    Notice(text: "The session is no longer connected. Return to Sessions to see the latest activity.")
                }
            }
            .padding(20).frame(maxWidth: 720).frame(maxWidth: .infinity)
        }
        .background(Theme.paper)
        .navigationTitle(session?.displayTitle ?? id).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let session, relay.permits(.interrupt, in: session) {
                Button("Interrupt", role: .destructive) {
                    Task { await model.send(.interrupt, to: session) }
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let session {
                VStack(spacing: 0) {
                    if session.tier == "LivePty" {
                        QuickKeys(session: session)
                    } else if session.tier == "NativeRpc" {
                        SteerBar(title: "Send instructions", enabled: relay.permits(.steer(""), in: session)) { text in
                            await model.send(.steer(text), to: session)
                        }
                    }
                }
                .frame(maxWidth: 720).background(.regularMaterial)
            }
        }
        .refreshable { await model.refresh() }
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
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    ForEach(keys, id: \.0) { label, value in
                        Button {
                            Task { await model.send(.pty(Data(value.utf8)), to: session) }
                        } label: {
                            Text(label).font(Theme.mono).padding(.horizontal, 12)
                                .frame(minWidth: 44, minHeight: 44)
                                .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 16).padding(.top, 8)
            }
            .disabled(!writable)
            if writable {
                SteerBar(title: "Type in terminal", enabled: true, terminal: true) { text in
                    await model.send(.pty(Data(text.utf8)), to: session)
                }
            } else {
                Text("Read-only terminal. Your Mac hasn’t granted keyboard access.")
                    .font(.footnote).foregroundStyle(Theme.muted).padding(12)
            }
        }
    }
}

private struct TerminalView: View {
    let screen: TerminalScreen
    let recovering: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let revision = screen.revision {
                HStack {
                    Text("\(screen.cols)×\(screen.lines.count)")
                    Spacer()
                    Text("rev \(String(revision))")
                }
                .font(.caption.monospaced()).foregroundStyle(Theme.muted)
                ScrollView(.horizontal) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(screen.lines.indices, id: \.self) { row in
                            Text(line(row)).fixedSize()
                        }
                    }
                    .font(Theme.mono).textSelection(.enabled)
                }
                .accessibilityLabel("Terminal screen")
            }
            if recovering { InlineLoader("Refreshing terminal…") }
            else if screen.revision == nil { Text("Waiting for terminal output…").foregroundStyle(Theme.muted) }
        }
        .panel(Theme.sunken)
    }

    private func line(_ row: Int) -> AttributedString {
        let value = screen.lines[row]
        guard row == screen.cursorRow else { return AttributedString(value.isEmpty ? " " : value) }
        let padded = value + String(repeating: " ", count: max(0, screen.cursorCol + 1 - value.count))
        let column = padded.index(padded.startIndex, offsetBy: screen.cursorCol)
        var cursor = AttributedString(String(padded[column]))
        cursor.backgroundColor = Theme.accent
        cursor.foregroundColor = Theme.sunken
        return AttributedString(String(padded[..<column])) + cursor +
            AttributedString(String(padded[padded.index(after: column)...]))
    }
}

private struct DiffView: View {
    let patch: String
    var body: some View {
        ScrollView(.horizontal) {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(Array(patch.components(separatedBy: "\n").enumerated()), id: \.offset) { _, line in
                    let color = line.hasPrefix("+") ? Theme.success : line.hasPrefix("-") ? Theme.danger : Theme.ink
                    Text(line).foregroundStyle(color)
                        .accessibilityLabel((line.hasPrefix("+") ? "Added " : line.hasPrefix("-") ? "Removed " : "") + line)
                }
            }
            .font(Theme.mono).textSelection(.enabled)
        }
        .accessibilityLabel("Changes").panel(Theme.sunken)
    }
}
