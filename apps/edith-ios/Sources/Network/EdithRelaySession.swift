import Combine
import Foundation

// A connection owns one WebSocket and one fresh Noise key schedule.
@MainActor
private final class RelayConnection {
    private let network: URLSession
    private let socket: URLSessionWebSocketTask
    private let binding: HostBinding
    let store: KeychainStore
    private var transport: NoiseTransport?
    private var packetSeq: UInt64 = 0
    private var envelopeSeq: UInt64 = 0
    private var heartbeat: Task<Void, Never>?
    private var lastReply = ContinuousClock.now
    private var confirmed = false
    private(set) var hostEpoch: UInt64 = 0

    init(binding: HostBinding, url: URL, store: KeychainStore) {
        self.binding = binding
        self.store = store
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        network = URLSession(configuration: config, delegate: RejectRedirects(), delegateQueue: nil)
        socket = network.webSocketTask(with: url)
        socket.maximumMessageSize = RelayWireCodec.maxFrameBytes
    }

    func close() {
        heartbeat?.cancel()
        heartbeat = nil
        socket.cancel(with: .goingAway, reason: nil)
        network.invalidateAndCancel()
        transport?.close()
        transport = nil
    }

    private func initiator() throws -> NoiseInitiator {
        var secret = try store.agreementKey(for: binding).rawRepresentation
        defer { secret.resetBytes(in: secret.indices) }
        return try NoiseInitiator(secret: secret, host: binding.hostX25519)
    }

    func open(token: String) async throws {
        socket.resume()
        heartbeat = Task { [weak self] in
            do {
                try await Task.sleep(for: .seconds(15))
                while !Task.isCancelled {
                    try await self?.checkHost()
                    try await Task.sleep(for: .seconds(15))
                }
            } catch {
                if !Task.isCancelled { self?.close() }
            }
        }
        try await sendFrame(.auth(token))
        let handshake = try initiator()
        defer { handshake.close() }
        try await packet(handshake.message1, epoch: 0)
        // Skip any stale in-flight PTY transport frames until the 48-byte Noise msg2 arrives.
        let (header, message2) = try await receiveHandshakeMessage2()
        try Task.checkCancellation()
        transport = try handshake.finish(message2)
        // The outer epoch is only a routing hint. Confirm with a command-free
        // encrypted Ping to engramd's hub, and wait for authenticated traffic.
        hostEpoch = header.sessionEpoch
        try await send("Ping", id: "hub-live", epoch: hostEpoch)
    }

    private func receiveHandshakeMessage2() async throws -> (RelayWireCodec.Header, Data) {
        while true {
            let (header, ciphertext) = try await receivePacket()
            if ciphertext.count == 48 {
                return (header, ciphertext)
            }
        }
    }

    private func checkHost() async throws {
        guard confirmed, lastReply.duration(to: .now) < .seconds(30) else {
            throw RelayFailure.disconnected
        }
        try await send("Ping", id: "hub-live", epoch: hostEpoch)
    }

    private func sendFrame(_ frame: RelayWireCodec.Frame) async throws {
        let data = try RelayWireCodec.encode(frame)
        // Submit synchronously before the first suspension. A concurrent key
        // press cannot overtake an earlier encrypted packet.
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            socket.send(.data(data)) { error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume() }
            }
        }
    }

    private func packet(_ data: Data, epoch: UInt64) async throws {
        guard packetSeq < .max else { throw RelayFailure.disconnected }
        packetSeq += 1
        try await sendFrame(.packet(header: .init(routingID: binding.routingID,
                sessionEpoch: epoch, seq: packetSeq, flags: 0), ciphertext: data))
    }

    func send(_ body: Any, id: String, epoch: UInt64) async throws {
        guard let transport, envelopeSeq < .max else { throw RelayFailure.disconnected }
        envelopeSeq += 1
        let frame = try SessionEnvelope(id: id, epoch: epoch, sequence: envelopeSeq, body: body).encode()
        let ciphertext = try transport.encrypt(frame)
        do {
            // The relay has one epoch per route. Individual session epochs
            // belong only to the authenticated envelopes on that route.
            try await packet(ciphertext, epoch: hostEpoch)
        } catch {
            // Never retry a write with uncertain delivery, or reuse its counter.
            close()
            throw error
        }
    }

    private func receivePacket() async throws -> (RelayWireCodec.Header, Data) {
        while true {
            guard case let .data(data) = try await socket.receive() else { throw RelayFailure.malformed }
            try Task.checkCancellation()
            switch try RelayWireCodec.decode(data) {
            case .ping: try await sendFrame(.pong)
            case .pong: continue
            case .error: throw RelayFailure.denied
            case let .packet(header, ciphertext) where header.routingID == binding.routingID:
                return (header, ciphertext)
            default: throw RelayFailure.malformed
            }
        }
    }

    func receive() async throws -> SessionEnvelope {
        while let transport {
            let (_, ciphertext) = try await receivePacket()
            let plaintext: Data
            do {
                plaintext = try transport.decrypt(ciphertext)
            } catch {
                // Ignore in-flight frames from a prior transport before host confirmation.
                if !confirmed { continue }
                throw error
            }
            guard let envelope = try SessionEnvelope.decode(plaintext) else { continue }
            confirmed = true
            lastReply = .now
            if envelope.id == "hub-live" { hostEpoch = envelope.epoch }
            if envelope.body as? String == "Ping" {
                try await send("Pong", id: envelope.id, epoch: envelope.epoch)
            }
            return envelope
        }
        throw RelayFailure.disconnected
    }
}

@MainActor
final class EdithRelaySession: ObservableObject {
    enum State: String {
        case offline = "Offline", connecting = "Connecting", connected = "Connected"
        case retrying = "Reconnecting", unavailable = "No relay", denied = "Access denied"
    }

    @Published private(set) var state: State = .offline
    @Published private(set) var sessions: [LiveSession] = []
    @Published private(set) var liveFeed: [FleetFeedEvent] = []
    /// True once the host has sent its initial catalog or session state on this connection.
    @Published private(set) var hasCompletedDiscovery = false
    /// Gate keys (`sessionID:epoch:gateID`) currently awaiting wire transmission.
    @Published private(set) var sendingGateKeys: Set<String> = []
    /// Gate keys whose send threw or lost connection before confirmation.
    @Published private(set) var unconfirmedGateKeys: Set<String> = []
    /// The pinned binding for the current connection. Its `capsMask` is updated
    /// in place when the host reports new grants; the connection is kept.
    @Published private(set) var binding: HostBinding?
    /// Latest catalog from the reserved `edith-host` channel (SPAWN devices).
    @Published private(set) var hostCatalog: HostCatalog?
    /// Increments each time a fresh secure channel is confirmed.
    @Published private(set) var connectionGeneration = 0
    /// The host itself reported caps on this connection. Host reports win over
    /// the gateway's display mirror.
    private(set) var hostReportedCaps = false
    var onGatesChanged: (() -> Void)?
    /// Host-reported grants differ from the stored binding. Persist them.
    var onHostCaps: ((HostBinding) -> Void)?
    var onSpawnResult: ((SpawnResult) -> Void)?
    private var connection: RelayConnection?
    private var worker: Task<Void, Never>?

    var caps: DeviceCapabilities { binding?.caps ?? [] }
    var canSpawn: Bool { state == .connected && caps.contains(.spawn) }

    static func gateKey(session: LiveSession, gate: SessionGate) -> String {
        "\(session.id):\(session.epoch):\(gate.id)"
    }

    func disconnect() {
        worker?.cancel()
        worker = nil
        connection?.close()
        connection = nil
        binding = nil
        hostCatalog = nil
        hostReportedCaps = false
        hasCompletedDiscovery = false
        sendingGateKeys.removeAll()
        unconfirmedGateKeys.removeAll()
        state = .offline
        sessions = []
        liveFeed = []
        onGatesChanged?()
    }

    /// Applies a grant change to the live binding without reconnecting.
    func refreshCaps(_ updated: HostBinding) {
        guard let current = binding, current.matchesPinnedIdentity(updated),
              current.capsMask != updated.capsMask else { return }
        applyBindingCaps(current.withCaps(updated.capsMask))
    }

    private func applyHostCaps(_ mask: Int) {
        guard DeviceCapabilities.isValidReported(mask), let current = binding else { return }
        hostReportedCaps = true
        guard current.capsMask != mask else { return }
        let updated = current.withCaps(mask)
        applyBindingCaps(updated)
        onHostCaps?(updated)
    }

    private func applyBindingCaps(_ updated: HostBinding) {
        binding = updated
        if !updated.caps.contains(.decide) {
            for index in sessions.indices where !sessions[index].gates.isEmpty {
                sessions[index].gates = []
            }
        }
        onGatesChanged?()
    }

    enum Route: Equatable { case host, session, ignore }

    /// Decides where an authenticated envelope goes. `edith-host` is consumed
    /// before session creation; only Event, Terminal, Transcript and Surface bodies reach sessions.
    nonisolated static func route(_ envelope: SessionEnvelope) -> Route {
        if envelope.id == HostEvents.sessionID { return .host }
        let body = envelope.body as? WireObject
        return body?["Event"] != nil || body?["Terminal"] != nil || body?["Transcript"] != nil || body?["Surface"] != nil
            ? .session : .ignore
    }

    private func handleHost(_ envelope: SessionEnvelope) {
        switch HostEvents.parse(envelope.body) {
        case .catalog(let catalog):
            hasCompletedDiscovery = true
            if let caps = catalog.caps { applyHostCaps(caps) }
            // Retain VIEW-level host metadata (hostKind, OS, arch) even when SPAWN
            // is not granted; SpawnSessionSheet gates launching on `relay.canSpawn`.
            if catalog != hostCatalog { hostCatalog = catalog }
        case .spawnResult(let result):
            onSpawnResult?(result)
        case .ignored:
            break
        }
    }

    func connect(_ host: HostBinding, gateway: GatewayClient) {
        disconnect()
        guard let url = host.relayURL else { state = .unavailable; return }
        binding = host
        state = .connecting
        worker = Task { [weak self] in
            var delay = 1
            var resume: [String: LiveSession] = [:]
            while !Task.isCancelled {
                do {
                    let token = try await gateway.relayToken(for: host)
                    try Task.checkCancellation()
                    let channel = RelayConnection(binding: host, url: url, store: gateway.store)
                    defer { channel.close() }
                    self?.connection = channel
                    try await channel.open(token: token)
                    while !Task.isCancelled {
                        let envelope = try await channel.receive()
                        guard let self, self.connection === channel, !Task.isCancelled else { return }
                        if self.state != .connected {
                            self.state = .connected
                            self.connectionGeneration &+= 1
                            // Old ciphertext is unusable under fresh IK keys. Ask
                            // the host for updates inside the new secure channel.
                            for previous in resume.values where previous.epoch == channel.hostEpoch {
                                try await channel.send(previous.resumeBody, id: previous.id, epoch: previous.epoch)
                            }
                        }
                        try Task.checkCancellation()
                        delay = 1
                        switch Self.route(envelope) {
                        case .host:
                            // The reserved host channel is never a session card.
                            self.handleHost(envelope)
                            continue
                        case .ignore:
                            // A heartbeat or command receipt is not an observed session.
                            continue
                        case .session:
                            break
                        }
                        try await self.receive(envelope, via: channel, previous: resume[envelope.id])
                        if self.sessions.contains(where: { $0.id == envelope.id }) {
                            resume[envelope.id] = nil
                        }
                    }
                } catch {
                    guard !Task.isCancelled, let self else { return }
                    self.connection = nil
                    if !self.sessions.isEmpty {
                        resume.removeAll()
                        for var session in self.sessions where session.status != "Exited" {
                            // Keep output and the terminal base, never stale
                            // approval controls, surfaces, or unfinished snapshot parts.
                            session.gates = []
                            session.surfaces = []
                            session.screen.discardPartialSnapshots()
                            session.awaitingSnapshot = false
                            resume[session.id] = session
                        }
                    }
                    self.sessions = []
                    self.liveFeed = []
                    self.hostCatalog = nil
                    self.hostReportedCaps = false
                    self.hasCompletedDiscovery = false
                    self.sendingGateKeys.removeAll()
                    self.onGatesChanged?()
                    if let failure = error as? GatewayError,
                       [.signInRequired, .unavailable, .status(401), .status(403), .status(404), .status(409)].contains(failure) {
                        self.state = .denied
                        return
                    }
                    self.state = .retrying
                }
                do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                delay = min(30, delay * 2)
            }
        }
    }

    private func receive(_ envelope: SessionEnvelope, via channel: RelayConnection, previous: LiveSession?) async throws {
        let index = sessions.firstIndex { $0.id == envelope.id }
        // Styling for a session we have not seen yet has nothing to overlay.
        if index == nil, (envelope.body as? WireObject)?["Terminal"] != nil { return }
        let current = index.map { sessions[$0] }
        var session = (current ?? previous).flatMap { $0.epoch == envelope.epoch ? $0 : nil }
            ?? LiveSession(id: envelope.id, epoch: envelope.epoch)
        if let last = session.lastSequence, last >= envelope.sequence { return }
        let previousActivity = current?.liveActivity
        let previousTranscriptID = current?.transcript.last?.id
        let recovery = try session.apply(envelope)
        if let index { sessions[index] = session }
        else {
            guard sessions.count < 100 else { throw RelayFailure.malformed }
            sessions.append(session)
        }
        recordLiveFeedIfChanged(
            session: session,
            previousActivity: previousActivity,
            previousTranscriptID: previousTranscriptID
        )
        if session.reportedCapsSequence == envelope.sequence, let caps = session.reportedCaps {
            applyHostCaps(caps)
        }
        hasCompletedDiscovery = true
        if current?.gates != session.gates || current?.tier != session.tier {
            let liveKeys = Set(sessions.flatMap { s in s.gates.map { Self.gateKey(session: s, gate: $0) } })
            unconfirmedGateKeys.formIntersection(liveKeys)
            sendingGateKeys.formIntersection(liveKeys)
            onGatesChanged?()
        }
        if let recovery { try await channel.send(recovery, id: session.id, epoch: session.epoch) }
    }

    private func recordLiveFeedIfChanged(
        session: LiveSession,
        previousActivity: LiveSessionActivity?,
        previousTranscriptID: String?
    ) {
        let nowMS = Int64(Date.now.timeIntervalSince1970 * 1000)
        var candidate: FleetFeedEvent?
        if let act = session.liveActivity, act != previousActivity {
            let text = act.latestFeed ?? act.detail
            if let text, !text.isEmpty, act.isWorking || act.latestFeed != nil {
                candidate = FleetFeedEvent(
                    id: "act:\(session.id):\(act.sinceMS):\(text.prefix(24))",
                    sessionID: session.id,
                    sessionEpoch: session.epoch,
                    sessionLabel: session.displayTitle,
                    repo: session.repo,
                    phase: act.phase,
                    text: text,
                    timestampMS: act.sinceMS > 0 ? act.sinceMS : nowMS
                )
            }
        } else if let last = session.transcript.last, last.id != previousTranscriptID {
            let raw = (last.role == .toolUse ? last.title.map { "Running \($0)" } : nil)
                ?? last.body.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: true).first.map(String.init)
                ?? ""
            let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleaned.isEmpty {
                let phase: String = switch last.role {
                case .toolUse: "running_tool"
                case .thinking: "thinking"
                default: "responding"
                }
                candidate = FleetFeedEvent(
                    id: "tx:\(session.id):\(last.id)",
                    sessionID: session.id,
                    sessionEpoch: session.epoch,
                    sessionLabel: session.displayTitle,
                    repo: session.repo,
                    phase: phase,
                    text: String(cleaned.prefix(180)),
                    timestampMS: last.timestampMS > 0 ? last.timestampMS : nowMS
                )
            }
        }
        guard let ev = candidate else { return }
        if liveFeed.prefix(8).contains(where: { $0.sessionID == ev.sessionID && $0.text == ev.text }) {
            return
        }
        liveFeed.insert(ev, at: 0)
        if liveFeed.count > 25 {
            liveFeed.removeLast(liveFeed.count - 25)
        }
    }

    enum Command {
        case decide(SessionGate, GateChoice), pty(Data), interrupt, steer(String)
        case steerNow(originalCommandID: String, text: String)
        case cancelQueuedSteer(originalCommandID: String)
        case resize(cols: Int, rows: Int)
        case requestScrollback(beforeSeq: UInt64?, limit: Int)
        case surfaceInteract(surfaceID: String, rev: UInt64, actionID: String, selectedIDs: [String], note: String?)
    }

    static func isValidSteerCommandID(_ id: String) -> Bool {
        id.count == 32 && id.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
    }

    func permits(_ command: Command, in session: LiveSession) -> Bool {
        guard let binding, state == .connected, session.status != "Exited",
              let live = sessions.first(where: { $0.id == session.id && $0.epoch == session.epoch }),
              live.tier == session.tier, live.status != "Exited" else { return false }
        let caps = binding.caps
        switch command {
        case .decide(let gate, _):
            let key = Self.gateKey(session: live, gate: gate)
            return live.tier == "NativeRpc" && caps.contains(.decide) && live.gates.contains(gate)
                && !gate.submitted && !unconfirmedGateKeys.contains(key)
                && gate.expiresAt > .now && !gate.summary.isEmpty
        case .steer: return live.tier == "NativeRpc" && !live.readOnly && caps.contains(.steer)
        case .steerNow(let origID, let text):
            return (live.tier == "NativeRpc" || live.tier == "LivePty")
                && !live.readOnly && caps.contains(.steer)
                && Self.isValidSteerCommandID(origID)
                && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .cancelQueuedSteer(let origID):
            return (live.tier == "NativeRpc" || live.tier == "LivePty")
                && !live.readOnly && caps.contains(.steer)
                && Self.isValidSteerCommandID(origID)
        case .pty: return live.tier == "LivePty" && caps.contains(.ptyWrite) && !live.readOnly
        case .interrupt:
            // The host requires STEER and PTY_WRITE for Interrupt on a LivePty.
            return live.tier == "LivePty" && caps.isSuperset(of: .interruptTerminal) && !live.readOnly
        case .resize(let cols, let rows):
            return live.tier == "LivePty" && caps.contains(.ptyWrite) && !live.readOnly
                && (20...400).contains(cols) && (5...200).contains(rows)
        case .requestScrollback(_, let limit):
            return live.tier == "LivePty" && caps.contains(.view) && live.screen.supportsTerminalExt
                && (1...200).contains(limit)
        case .surfaceInteract(let surfaceID, let rev, let actionID, let selectedIDs, let note):
            let interaction = SurfaceInteraction(
                commandID: Array(repeating: 0, count: 16),
                surfaceID: surfaceID,
                rev: rev,
                actionID: actionID,
                selectedIDs: selectedIDs,
                note: note
            )
            guard !live.readOnly, caps.contains(.steer), interaction.isValid,
                  let surface = live.surfaces.first(where: { $0.surfaceID == surfaceID }),
                  surface.rev == rev,
                  surface.actions.contains(where: { $0.id == actionID }) else {
                return false
            }
            return true
        }
    }

    func sendSurfaceInteraction(
        surfaceID: String,
        rev: UInt64,
        actionID: String,
        selectedIDs: [String] = [],
        note: String? = nil,
        to session: LiveSession
    ) async throws {
        try await send(
            .surfaceInteract(
                surfaceID: surfaceID,
                rev: rev,
                actionID: actionID,
                selectedIDs: selectedIDs,
                note: note
            ),
            to: session
        )
    }

    /// Starts an agent on the Mac via the reserved host channel. Delivery is
    /// never retried: an uncertain send must be checked, not repeated.
    func spawn(_ operation: SpawnOperation) async throws {
        guard let connection, canSpawn else { throw RelayFailure.denied }
        try await connection.send(operation.wireBody, id: HostEvents.sessionID, epoch: connection.hostEpoch)
        guard self.connection === connection else { throw RelayFailure.disconnected }
    }

    /// Asks the host to re-send its catalog and session snapshot (host `RequestSnapshot`).
    func refreshHostCatalog() async throws {
        guard let connection, canSpawn || (state == .connected && caps.contains(.view)) else {
            throw RelayFailure.disconnected
        }
        try await connection.send(SessionEnvelope.control("RequestSnapshot"), id: HostEvents.sessionID,
                                  epoch: connection.hostEpoch)
        guard self.connection === connection else { throw RelayFailure.disconnected }
    }

    func send(_ command: Command, to session: LiveSession) async throws {
        guard let connection, let binding, permits(command, in: session) else { throw RelayFailure.denied }
        let body: WireObject
        var decideKey: String?
        var decideGateID: String?
        var steerEcho: (text: String, commandID: String)?
        var steerStatusUpdate: (commandID: String, body: String, title: String?)?
        switch command {
        case .decide(let gate, let choice):
            guard let i = sessions.firstIndex(where: { $0.id == session.id && $0.epoch == session.epoch }),
                  sessions[i].gates.contains(gate) else { throw RelayFailure.invalidGate }
            let key = Self.gateKey(session: session, gate: gate)
            guard !sendingGateKeys.contains(key) else { throw RelayFailure.invalidGate }
            body = try gate.signedControl(choice, sessionID: session.id, epoch: session.epoch,
                                          binding: binding, key: connection.store.signingKey(for: binding))
            decideKey = key
            decideGateID = gate.id
            sendingGateKeys.insert(key)
            unconfirmedGateKeys.remove(key)
        case .pty(let data):
            guard (1...4096).contains(data.count) else { throw RelayFailure.malformed }
            body = SessionEnvelope.control("PtyInput", ["data": Array(data)])
        case .interrupt:
            body = SessionEnvelope.control("Interrupt")
        case .steer(let text):
            guard !text.isEmpty, text.count <= 1000, text.utf8.count <= 32_768 else { throw RelayFailure.malformed }
            let commandIDBytes = SessionEnvelope.randomID()
            let commandIDHex = commandIDBytes.map { String(format: "%02x", $0) }.joined()
            steerEcho = (text: text, commandID: commandIDHex)
            body = ["Control": ["Steer": ["text": text, "command_id": commandIDBytes] as WireObject]]
        case .steerNow(let origID, let text):
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            let wireText = "\u{1e}edith-steer-now:\(origID):\(trimmed)"
            guard Self.isValidSteerCommandID(origID), !trimmed.isEmpty, wireText.utf8.count <= 32_768 else {
                throw RelayFailure.malformed
            }
            steerStatusUpdate = (commandID: origID, body: "Sending now…", title: nil)
            body = ["Control": ["Steer": ["text": wireText, "command_id": SessionEnvelope.randomID()] as WireObject]]
        case .cancelQueuedSteer(let origID):
            guard Self.isValidSteerCommandID(origID) else { throw RelayFailure.malformed }
            let wireText = "\u{1e}edith-steer-cancel:\(origID)"
            steerStatusUpdate = (commandID: origID, body: "Cancelled", title: "cancelled")
            body = ["Control": ["Steer": ["text": wireText, "command_id": SessionEnvelope.randomID()] as WireObject]]
        case .resize(let cols, let rows):
            body = SessionEnvelope.control("Resize", ["cols": cols, "rows": rows])
        case .requestScrollback(let before, let limit):
            body = ["Terminal": ["RequestScrollback": [
                "command_id": SessionEnvelope.randomID(),
                "before_seq": before.map { String($0) as Any } ?? NSNull(),
                "limit": limit
            ] as WireObject]]
        case .surfaceInteract(let surfaceID, let rev, let actionID, let selectedIDs, let note):
            let interaction = SurfaceInteraction(
                commandID: SessionEnvelope.randomID(),
                surfaceID: surfaceID,
                rev: rev,
                actionID: actionID,
                selectedIDs: selectedIDs,
                note: note
            )
            guard interaction.isValid else { throw RelayFailure.malformed }
            body = interaction.wireBody
        }
        do {
            try await connection.send(body, id: session.id, epoch: session.epoch)
            guard self.connection === connection else { throw RelayFailure.disconnected }
            if let steerEcho,
               let i = sessions.firstIndex(where: { $0.id == session.id && $0.epoch == session.epoch }) {
                sessions[i].appendLocalSteer(steerEcho.text, commandID: steerEcho.commandID)
            }
            if let steerStatusUpdate,
               let i = sessions.firstIndex(where: { $0.id == session.id && $0.epoch == session.epoch }) {
                sessions[i].updateLocalSteerStatus(
                    commandID: steerStatusUpdate.commandID,
                    body: steerStatusUpdate.body,
                    title: steerStatusUpdate.title
                )
            }
            if let decideKey, let decideGateID {
                sendingGateKeys.remove(decideKey)
                unconfirmedGateKeys.remove(decideKey)
                if let i = sessions.firstIndex(where: { $0.id == session.id && $0.epoch == session.epoch }),
                   let j = sessions[i].gates.firstIndex(where: { $0.id == decideGateID }) {
                    sessions[i].gates[j].submitted = true
                }
                onGatesChanged?()
            }
        } catch {
            if let decideKey {
                sendingGateKeys.remove(decideKey)
                unconfirmedGateKeys.insert(decideKey)
                onGatesChanged?()
            }
            throw error
        }
    }

    deinit { worker?.cancel() }

    #if DEBUG
    /// Test seam: install a connected binding and host records without a socket.
    func installForTesting(binding: HostBinding, state: State = .connected, sessions: [LiveSession] = [], liveFeed: [FleetFeedEvent] = [], hasCompletedDiscovery: Bool = true) {
        self.binding = binding
        self.state = state
        self.sessions = sessions
        self.liveFeed = liveFeed
        self.hasCompletedDiscovery = hasCompletedDiscovery
    }

    func ingestHostForTesting(_ envelope: SessionEnvelope) {
        handleHost(envelope)
    }

    func ingestSessionForTesting(_ envelope: SessionEnvelope) throws {
        guard Self.route(envelope) == .session else { return }
        let index = sessions.firstIndex { $0.id == envelope.id }
        if index == nil, (envelope.body as? WireObject)?["Terminal"] != nil { return }
        var session = index.map { sessions[$0] } ?? LiveSession(id: envelope.id, epoch: envelope.epoch)
        _ = try session.apply(envelope)
        if let index { sessions[index] = session } else { sessions.append(session) }
        if session.reportedCapsSequence == envelope.sequence, let caps = session.reportedCaps {
            applyHostCaps(caps)
        }
    }
    #endif
}
