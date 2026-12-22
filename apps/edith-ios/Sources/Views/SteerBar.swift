import SwiftUI

struct SteerBar: View {
    let title: String
    let enabled: Bool
    var terminal = false
    let onSend: (String) async -> Bool

    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var voice = VoiceSteerService()
    @State private var draft = ""
    @State private var prefix = ""
    @State private var sending = false
    @State private var starting: Task<Void, Never>?
    @GestureState private var holding = false
    @FocusState private var editing: Bool
    @FocusState private var micFocused: Bool

    private var dictating: Bool { voice.isRecording || voice.isStarting }
    private var canRecord: Bool { enabled && !sending && !voice.isFinishing }
    private var overLimit: Bool { !terminal && draft.count > 1000 }
    private var canSend: Bool {
        canRecord && !dictating && !overLimit && !(terminal ? draft : draft.trimmingCharacters(in: .whitespacesAndNewlines)).isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if overLimit {
                Text("Message too long (\(draft.count)/1000 characters).")
                    .font(.footnote)
                    .foregroundStyle(Theme.danger)
            } else if !terminal && draft.count >= 850 {
                Text("\(draft.count)/1000 characters")
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
            } else if let status {
                Text(status)
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(alignment: .bottom, spacing: 4) {
                TextField(title, text: $draft, axis: .vertical)
                    .lineLimit(1...5)
                    .textInputAutocapitalization(terminal ? .never : .sentences)
                    .autocorrectionDisabled(terminal)
                    .focused($editing)
                    .disabled(!enabled || dictating || voice.isFinishing)
                    .frame(minHeight: 44)
                    .padding(.leading, 12)
                    .onChange(of: draft) {
                        if editing && voice.errorMessage != nil { voice.cancel() }
                    }
                microphone
                Button(action: send) {
                    Glyph("arrow-up", size: 20)
                        .foregroundStyle(canSend ? Theme.surface : Theme.muted)
                        .frame(width: 36, height: 36)
                        .background(canSend ? Theme.accent : Theme.line, in: Circle())
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.return, modifiers: .command)
                .accessibilityLabel("Send message")
                .disabled(!canSend)
            }
            .padding(4)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 24))
            .overlay {
                RoundedRectangle(cornerRadius: 24)
                    .strokeBorder(editing || micFocused || dictating ? Theme.accent : Theme.line)
                    .allowsHitTesting(false)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .onChange(of: voice.transcript) { _, transcript in
            guard !transcript.isEmpty else { return }
            draft = prefix + transcript
        }
        .onChange(of: enabled) { if !enabled { cancel() } }
        .onChange(of: scenePhase) { if scenePhase != .active { cancel() } }
        .onDisappear(perform: cancel)
    }

    private var status: String? {
        if sending { return "Sending…" }
        if voice.isStarting { return "Starting dictation…" }
        if voice.isRecording { return "Listening…" }
        if voice.isFinishing { return "Finishing dictation…" }
        return voice.errorMessage
    }

    private var microphone: some View {
        Glyph(voice.isRecording ? "square" : "mic", size: 20)
            .foregroundStyle(dictating ? Theme.surface : Theme.muted)
            .frame(width: 36, height: 36)
            .background(dictating ? Theme.accent : Color.clear, in: Circle())
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
            .opacity(canRecord ? 1 : 0.48)
            .gesture(DragGesture(minimumDistance: 0).updating($holding) { _, pressed, _ in
                pressed = true
            })
            .onChange(of: holding) { _, pressed in
                if pressed { begin() } else { end() }
            }
            .focusable()
            .focused($micFocused)
            .onKeyPress(keys: [.space, .return], phases: .down) { _ in
                toggle()
                return .handled
            }
            .accessibilityRepresentation {
                Button(dictating ? "Stop dictation" : "Start dictation", action: toggle)
                    .accessibilityHint("Review the draft before sending.")
                    .disabled(!canRecord)
            }
            .disabled(!canRecord)
    }

    private func toggle() {
        if dictating { end() } else { begin() }
    }

    private func begin() {
        guard canRecord, !dictating, scenePhase == .active else { return }
        editing = false
        prefix = draft + (draft.last?.isWhitespace == false ? " " : "")
        starting = Task { await voice.start() }
    }

    private func end() {
        starting?.cancel()
        starting = nil
        voice.stop()
    }

    private func cancel() {
        starting?.cancel()
        starting = nil
        voice.cancel()
        prefix = ""
    }

    private func send() {
        guard canSend else { return }
        let pending = draft
        cancel()
        sending = true
        Task {
            let sent = await onSend(terminal ? pending : pending.trimmingCharacters(in: .whitespacesAndNewlines))
            if sent && draft == pending { draft = "" }
            sending = false
        }
    }
}
