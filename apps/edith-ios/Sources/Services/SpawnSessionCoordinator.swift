import Foundation

/// Drives one `+ New session` request: send Spawn once, correlate the host's
/// `edith-spawn-result` with the matching LivePty session (either arrival
/// order), then navigate. Spawn is never retried automatically.
@MainActor
final class SpawnSessionCoordinator: ObservableObject {
    enum Phase: Equatable {
        case idle
        case submitting(commandID: String)
        case waitingForSession(commandID: String, sessionID: String)
        case started(Destination)
        case failed(SpawnFailure)
        /// No confirmation in time. `sessionID` is known if the host replied.
        case timedOut(commandID: String, sessionID: String?)
    }

    @Published private(set) var phase: Phase = .idle
    @Published private(set) var drafts: [String: String] = [:]

    /// Sends the operation. Injected so the flow is testable without a socket.
    var send: (SpawnOperation) async throws -> Void = { _ in throw RelayFailure.disconnected }
    /// Writes PTY bytes to a session; returns whether delivery was confirmed.
    var deliver: (LiveSession, Data) async -> Bool = { _, _ in false }
    /// Whether this device may type into terminals right now.
    var canDeliverPrompt: () -> Bool = { false }
    /// Asks the host for fresh state when the user taps Check status.
    var onCheckStatus: () async -> Void = {}

    private let timeout: Duration
    private let promptDelay: Duration
    private var commandID: String?
    private var prompt: String?
    private var promptTargets: [String: String] = [:]
    private var lastSessions: [LiveSession] = []
    private var timer: Task<Void, Never>?
    private var promptTasks: [String: Task<Void, Never>] = [:]
    private var scopeGeneration: UInt64 = 0
    private(set) var sendCount = 0

    init(timeout: Duration = .seconds(10), promptDelay: Duration = .milliseconds(600)) {
        self.timeout = timeout
        self.promptDelay = promptDelay
    }

    var isBusy: Bool {
        switch phase {
        case .submitting, .waitingForSession: true
        default: false
        }
    }

    func start(_ operation: SpawnOperation, prompt rawPrompt: String?) async {
        guard !isBusy else { return }
        let trimmed = rawPrompt?.trimmingCharacters(in: .whitespacesAndNewlines)
        let command = operation.commandHex
        commandID = command
        prompt = (trimmed?.isEmpty ?? true) ? nil : trimmed
        phase = .submitting(commandID: command)
        arm(command)
        sendCount += 1
        do {
            try await send(operation)
        } catch {
            guard commandID == command, case .submitting = phase else { return }
            timer?.cancel()
            phase = .failed(.undelivered)
        }
    }

    func handle(_ result: SpawnResult) {
        guard let commandID, result.commandID == commandID else { return }
        switch phase {
        case .submitting, .timedOut(_, nil):
            if result.ok, let session = result.sessionID {
                if let prompt { promptTargets[session] = prompt }
                prompt = nil
                phase = .waitingForSession(commandID: commandID, sessionID: session)
                arm(commandID)
                observe(lastSessions)
            } else {
                timer?.cancel()
                prompt = nil
                phase = .failed(result.failure ?? .unknown)
            }
        default:
            break
        }
    }

    func observe(_ sessions: [LiveSession]) {
        lastSessions = sessions
        let target: String?
        switch phase {
        case .waitingForSession(_, let session), .timedOut(_, .some(let session)): target = session
        default: target = nil
        }
        if let target, let live = Self.liveTerminal(target, in: sessions) {
            timer?.cancel()
            phase = .started(.session(live.id, live.epoch))
        }
        for (sessionID, text) in promptTargets {
            guard let live = Self.liveTerminal(sessionID, in: sessions), live.screen.revision != nil else { continue }
            promptTargets[sessionID] = nil
            deliverPrompt(text, to: live)
        }
    }

    /// Takes the pending navigation exactly once.
    func consumeDestination() -> Destination? {
        guard case .started(let destination) = phase else { return nil }
        phase = .idle
        return destination
    }

    /// Non-destructive lookup for a first instruction that could not be typed
    /// automatically. Safe to read from SwiftUI `View.body`.
    func draft(for sessionID: String) -> String? {
        drafts[sessionID]
    }

    /// Consumes a pending fallback draft after the composer adopts it.
    func clearDraft(for sessionID: String) {
        drafts.removeValue(forKey: sessionID)
    }

    /// A first instruction that could not be typed for the user; shown as an
    /// editable composer draft instead. Taken once.
    func takeDraft(for sessionID: String) -> String? {
        drafts.removeValue(forKey: sessionID)
    }

    func checkStatus() async {
        guard case .timedOut = phase else { return }
        observe(lastSessions)
        if case .timedOut = phase { await onCheckStatus() }
    }

    /// Clears a finished, failed or timed-out request. Never resends.
    func reset() {
        guard !isBusy else { return }
        timer?.cancel()
        phase = .idle
        commandID = nil
        prompt = nil
    }

    /// Hard-resets all in-flight spawn state and buffered drafts on host switch,
    /// revocation, or sign-out so prompts never leak across hosts or accounts.
    var hasPendingPrompt: Bool {
        prompt != nil || !promptTargets.isEmpty || !promptTasks.isEmpty
    }

    func forceReset() {
        scopeGeneration &+= 1
        timer?.cancel()
        timer = nil
        for task in promptTasks.values { task.cancel() }
        promptTasks.removeAll()
        phase = .idle
        commandID = nil
        prompt = nil
        promptTargets.removeAll()
        drafts.removeAll()
        lastSessions.removeAll()
    }

    /// Cancels any scheduled first instruction without discarding an already-spawned session.
    func cancelPendingPrompts() {
        scopeGeneration &+= 1
        prompt = nil
        promptTargets.removeAll()
        for task in promptTasks.values { task.cancel() }
        promptTasks.removeAll()
    }

    private func arm(_ command: String) {
        timer?.cancel()
        timer = Task { [weak self, timeout] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled, let self, self.commandID == command else { return }
            switch self.phase {
            case .submitting: self.phase = .timedOut(commandID: command, sessionID: nil)
            case .waitingForSession(_, let session): self.phase = .timedOut(commandID: command, sessionID: session)
            default: break
            }
        }
    }

    private func deliverPrompt(_ text: String, to session: LiveSession) {
        // Multiline or unsafe drafts are never transformed silently; they
        // become an editable composer draft instead.
        guard canDeliverPrompt(), let bytes = try? PTYInputEncoder.submission(text) else {
            drafts[session.id] = text
            return
        }
        let generation = scopeGeneration
        let targetID = session.id
        let targetEpoch = session.epoch
        promptTasks[targetID]?.cancel()
        promptTasks[targetID] = Task { [weak self, promptDelay] in
            defer {
                if let self, self.scopeGeneration == generation {
                    self.promptTasks.removeValue(forKey: targetID)
                }
            }
            if promptDelay > .zero {
                do { try await Task.sleep(for: promptDelay) } catch { return }
            }
            guard let self, !Task.isCancelled, self.scopeGeneration == generation,
                  let live = Self.liveTerminal(targetID, in: self.lastSessions),
                  live.epoch == targetEpoch else { return }
            guard self.canDeliverPrompt() else {
                self.drafts[targetID] = text
                return
            }
            let ok = await self.deliver(live, bytes)
            guard !Task.isCancelled, self.scopeGeneration == generation,
                  self.lastSessions.contains(where: { $0.id == targetID && $0.epoch == targetEpoch }) else { return }
            if !ok { self.drafts[targetID] = text }
        }
    }

    private static func liveTerminal(_ id: String, in sessions: [LiveSession]) -> LiveSession? {
        sessions.first { $0.id == id && $0.tier == "LivePty" && $0.status != "Exited" }
    }
}
