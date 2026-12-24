import SwiftUI

struct SteerBar: View {
    let title: String
    let enabled: Bool
    var terminal = false
    /// Prefills an empty draft once (e.g. a first instruction that could not be
    /// typed automatically). Never sent without the user tapping Send.
    var initialDraft: String? = nil
    var onConsumeInitialDraft: (() -> Void)? = nil
    var externalDraft: Binding<String>? = nil
    var previewSending: Bool = false
    let onSend: (String) async -> Bool

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var voice = VoiceSteerService()
    @State private var localDraft = ""
    @State private var prefix = ""
    @State private var sending = false
    @State private var starting: Task<Void, Never>?
    @GestureState private var holding = false
    @FocusState private var editing: Bool
    @FocusState private var micFocused: Bool

    private var draftBinding: Binding<String> {
        externalDraft ?? $localDraft
    }
    private var draft: String {
        get { externalDraft?.wrappedValue ?? localDraft }
        nonmutating set {
            if let externalDraft { externalDraft.wrappedValue = newValue }
            else { localDraft = newValue }
        }
    }

    private var isSending: Bool { sending || previewSending }
    private var dictating: Bool { voice.isRecording || voice.isStarting }
    private var focused: Bool { editing || micFocused || dictating }
    private var canRecord: Bool { enabled && !isSending && !voice.isFinishing }
    private var overLimit: Bool { !terminal && draft.count > 1000 }
    /// Terminal drafts are framed by `PTYInputEncoder`; explain why Send is off.
    private var terminalIssue: PTYInputEncoder.InputError? {
        guard terminal else { return nil }
        let issue = PTYInputEncoder.issue(for: draft)
        return issue == .empty ? nil : issue
    }
    private var canSend: Bool {
        canRecord && !dictating && !overLimit && terminalIssue == nil
            && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    private var fieldPlaceholder: String {
        if voice.isStarting { return "Starting dictation…" }
        if voice.isRecording { return "Listening…" }
        if voice.isFinishing { return "Finishing dictation…" }
        return title
    }

    var body: some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            if let error = voice.errorMessage, !error.isEmpty {
                statusRow(
                    text: error,
                    tone: .danger,
                    icon: "circle-alert"
                )
            }

            if overLimit {
                statusRow(
                    text: "\(draft.count - 1000) characters over the limit",
                    tone: .danger,
                    icon: "circle-alert"
                )
            } else if !terminal && draft.count >= 850 {
                Text("\(draft.count)/1000 characters")
                    .font(Theme.meta.monospacedDigit())
                    .foregroundStyle(Theme.muted)
                    .padding(.horizontal, DS.s1)
            } else if let issue = terminalIssue, !dictating {
                terminalIssueRow(issue)
            }

            HStack(alignment: .bottom, spacing: DS.s1) {
                TextField(fieldPlaceholder, text: draftBinding, axis: .vertical)
                    .font(terminal ? Theme.mono : Theme.body)
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1...5)
                    .textInputAutocapitalization(terminal ? .never : .sentences)
                    .autocorrectionDisabled(terminal)
                    .focused($editing)
                    .disabled(!enabled || isSending || dictating || voice.isFinishing)
                    .frame(minHeight: DS.minTap)
                    .padding(.leading, DS.s3)
                    .onChange(of: draft) {
                        if editing && voice.errorMessage != nil { voice.cancel() }
                    }

                microphone

                Button(action: send) {
                    ZStack {
                        if isSending || voice.isFinishing {
                            EdithPixelLoader(variant: .dots, size: .sm, tint: Theme.accentInk)
                        } else {
                            Glyph("arrow-up", size: DS.iconMD)
                                .foregroundStyle(canSend ? Theme.accentInk : Theme.muted)
                        }
                    }
                    .frame(width: 36, height: 36)
                    .background((canSend || isSending || voice.isFinishing) ? Theme.accent : Theme.surfaceField, in: Circle())
                    .overlay {
                        if !canSend && !isSending && !voice.isFinishing {
                            Circle()
                                .strokeBorder(Theme.line, lineWidth: DS.hairline)
                        }
                    }
                    .frame(width: DS.minTap, height: DS.minTap)
                    .contentShape(Rectangle())
                }
                .buttonStyle(IconTactileButtonStyle())
                .keyboardShortcut(.return, modifiers: .command)
                .accessibilityLabel(sendAccessibilityLabel)
                .disabled(!canSend)
                .animation(reduceMotion ? nil : DS.fast, value: canSend)
                .animation(reduceMotion ? nil : DS.fast, value: isSending)
            }
            .padding(DS.s1)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: DS.rBar, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: DS.rBar, style: .continuous)
                    .strokeBorder(
                        focused ? Theme.accent : Theme.line,
                        lineWidth: focused ? DS.focusWidth : DS.hairline
                    )
                    .allowsHitTesting(false)
            }
            .cardElevation(.floating)
            .animation(reduceMotion ? nil : DS.fast, value: focused)
        }
        .padding(.horizontal, DS.s4)
        .padding(.vertical, DS.s2)
        .onChange(of: voice.transcript) { _, transcript in
            guard !transcript.isEmpty else { return }
            draft = prefix + transcript
        }
        .onChange(of: enabled) { if !enabled { cancel() } }
        .onChange(of: scenePhase) { if scenePhase != .active { cancel() } }
        .onAppear(perform: adoptInitialDraft)
        .onChange(of: initialDraft) { adoptInitialDraft() }
        .onDisappear(perform: cancel)
    }

    private func adoptInitialDraft() {
        guard draft.isEmpty, let initialDraft, !initialDraft.isEmpty else { return }
        draft = initialDraft
        onConsumeInitialDraft?()
    }

    @ViewBuilder
    private func terminalIssueRow(_ issue: PTYInputEncoder.InputError) -> some View {
        switch issue {
        case .multiline:
            HStack(spacing: DS.s2) {
                Glyph("circle-alert", size: DS.iconSM)
                    .foregroundStyle(Theme.warning)
                Text("Can’t safely paste multiple lines.")
                    .font(Theme.meta)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: DS.s1)
                Button("Make one line") { draft = PTYInputEncoder.singleLine(draft) }
                    .buttonStyle(QuietAction())
            }
            .padding(.horizontal, DS.s1)
        case .tooLarge:
            statusRow(text: "Over the 4,095-byte terminal limit.", tone: .danger, icon: "circle-alert")
        case .disallowedCharacters:
            statusRow(text: "Remove control or text-direction characters.", tone: .danger,
                      icon: "circle-alert")
        case .empty:
            EmptyView()
        }
    }

    @ViewBuilder
    private func statusRow(
        text: String,
        tone: StatusTone,
        icon: String? = nil
    ) -> some View {
        HStack(spacing: DS.s2) {
            if let icon {
                Glyph(icon, size: DS.iconSM)
                    .foregroundStyle(tone.foreground)
            }
            Text(text)
                .font(Theme.meta)
                .foregroundStyle(tone == .danger ? Theme.danger : tone == .accent ? Theme.accent : Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, DS.s1)
    }

    private var sendAccessibilityLabel: String {
        if isSending { return "Sending message" }
        if voice.isFinishing { return "Finishing dictation" }
        return "Send message"
    }

    private var micAccessibilityLabel: String {
        if voice.isFinishing { return "Finishing dictation" }
        return dictating ? "Stop dictation" : "Start dictation"
    }

    private var microphone: some View {
        Glyph(voice.isRecording ? "square" : "mic", size: DS.iconMD)
            .foregroundStyle(dictating ? Theme.accentInk : Theme.muted)
            .frame(width: 36, height: 36)
            .background(
                dictating ? Theme.accent : (holding && canRecord ? Theme.pressBg : Color.clear),
                in: Circle()
            )
            .frame(width: DS.minTap, height: DS.minTap)
            .contentShape(Rectangle())
            .tactilePress(isPressed: holding && canRecord, scale: 0.92)
            .animation(reduceMotion ? nil : DS.fast, value: dictating)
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
                Button(micAccessibilityLabel, action: toggle)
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

private struct IconTactileButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let pressed = configuration.isPressed && enabled
        configuration.label
            .scaleEffect(pressed && !reduceMotion ? 0.92 : 1)
            .animation(reduceMotion ? nil : DS.springPress, value: pressed)
    }
}
