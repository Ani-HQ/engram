import Combine
import CryptoKit
import Foundation
import UserNotifications

enum InboxFilter: Hashable {
    case actionable
    case all
}

enum Destination: Hashable {
    case session(String, UInt64)
    case request(String)
    case inbox(InboxFilter)
    case example
}

struct LiveGateItem: Identifiable {
    let session: LiveSession
    let gate: SessionGate
    var id: String { "\(session.id):\(session.epoch):\(gate.id)" }
}

@MainActor
final class AppModel: ObservableObject {
    let relay = EdithRelaySession()
    let notifications = NotificationManager()
    let spawner = SpawnSessionCoordinator()
    private var spawnObservation: AnyCancellable?
    @Published private(set) var gateway: GatewayClient?
    @Published private(set) var hosts: [HostBinding] = []
    @Published private(set) var activeHost: HostBinding?
    @Published private(set) var requests: [AttentionRequest] = []
    @Published private(set) var hasLoadedRequests = false
    @Published private(set) var refreshing = false
    @Published private(set) var resolving: String?
    @Published private(set) var refreshError: String?
    @Published private(set) var uncertain: Set<String> = []
    @Published var path: [Destination] = []
    @Published var problem: String?
    @Published var approval: Approval?
    private var notified = Set<String>()
    private var lastRegisteredAPNsKey: String?
    private var scope = UUID()
    var pollingID: UUID { scope }

    var gatewayURL: String { (gateway?.baseURL ?? GatewayClient.defaultBaseURL).absoluteString }
    var pending: [AttentionRequest] { requests.filter { $0.status == "pending" } }
    var liveGates: [LiveGateItem] {
        relay.sessions.flatMap { session in
            session.gates
                .filter { relay.permits(.decide($0, .approve), in: session) }
                .map { LiveGateItem(session: session, gate: $0) }
        }
    }
    var actionableRequests: [AttentionRequest] { requests.filter { $0.canDecide } }
    var passiveRequests: [AttentionRequest] {
        requests.filter { $0.status == "pending" && !$0.canDecide && !$0.isExpired }
    }
    var actionableCount: Int { liveGates.count + actionableRequests.count }
    var pendingCount: Int {
        pending.count + liveGates.count
    }

    init() {
        relay.onGatesChanged = { [weak self] in self?.syncNotifications() }
        relay.onHostCaps = { [weak self] binding in self?.applyCaps(binding.capsMask, for: binding, source: .host) }
        relay.onSpawnResult = { [weak self] result in self?.spawner.handle(result) }
        configureSpawner()
        notifications.onAction = { [weak self] id, action in await self?.handle(id, action) }
        notifications.onDeviceToken = { [weak self] _, _ in await self?.syncAPNsRegistration() }
        notifications.onRemoteAction = { [weak self] id, kind, action in await self?.handleRemote(id, kind, action) }
        do { try configure(UserDefaults.standard.string(forKey: "gatewayURL") ?? "") }
        catch { problem = "Unlock your device and check the gateway in Settings." }
    }

    func configure(_ address: String) throws {
        let client = try GatewayClient(baseURL: GatewayClient.baseURL(address))
        try activate(client)
        UserDefaults.standard.set(client.baseURL.absoluteString, forKey: "gatewayURL")
    }

    private func activate(_ client: GatewayClient) throws {
        scope = UUID()
        path = []
        approval = nil
        requests = []
        hasLoadedRequests = false
        refreshing = false
        resolving = nil
        refreshError = nil
        uncertain.removeAll()
        lastRegisteredAPNsKey = nil
        notifications.setPushRegistered(false)
        spawner.forceReset()
        relay.disconnect()
        gateway = client
        activeHost = nil
        hosts = []
        hosts = try client.bindings()
        if let host = hosts.last { select(host) }
    }

    func signIn(_ token: String) async throws {
        guard let gateway else { throw GatewayError.signInRequired }
        try await gateway.signIn(token: token)
        guard self.gateway === gateway else { throw CancellationError() }
        try activate(gateway)
        await syncAPNsRegistration()
    }

    func signIn(email: String, code: String) async throws {
        guard let gateway else { throw GatewayError.signInRequired }
        try await gateway.signIn(email: email, code: code)
        guard self.gateway === gateway else { throw CancellationError() }
        try activate(gateway)
        await syncAPNsRegistration()
    }

    func signOut() throws {
        guard let gateway else { return }
        try gateway.signOut()
        try activate(gateway)
    }

    func claimPairing(_ code: String) async throws -> PendingPairingClaim {
        guard let gateway else { throw GatewayError.signInRequired }
        return try await gateway.claimPairing(code: code)
    }

    func completePairingExchange(_ claim: PendingPairingClaim) async throws -> Bool {
        guard let gateway else { throw GatewayError.signInRequired }
        let confirmed = try await gateway.exchangePairingSession(claim)
        guard confirmed else { return false }
        guard self.gateway === gateway else { throw CancellationError() }
        try activate(gateway)
        if activeHost?.id != claim.binding.id, hosts.contains(where: { $0.matchesPinnedIdentity(claim.binding) }) {
            select(claim.binding)
        }
        await syncAPNsRegistration()
        return true
    }

    func pair(_ code: String) async throws {
        guard let gateway else { throw GatewayError.signInRequired }
        let host = try await gateway.pair(code: code)
        guard self.gateway === gateway else { throw CancellationError() }
        hosts = try gateway.bindings()
        select(host)
    }

    func select(_ binding: HostBinding) {
        guard let gateway, let current = hosts.first(where: { $0.matchesPinnedIdentity(binding) }) else { return }
        spawner.forceReset()
        path = []
        approval = nil
        activeHost = current
        relay.connect(current, gateway: gateway)
    }

    // MARK: - Capabilities

    /// Mirrors a grant change into Keychain, `hosts`, `activeHost` and the live
    /// relay binding in place. Never reconnects or re-pairs.
    func applyCaps(_ mask: Int, for binding: HostBinding, source: CapabilitySource) {
        guard DeviceCapabilities.isValidReported(mask),
              let stored = hosts.first(where: { $0.matchesPinnedIdentity(binding) }) else { return }
        let isActive = activeHost?.matchesPinnedIdentity(stored) == true
        guard CapabilityReconciler.shouldApply(source, hostReportedOnActiveConnection: isActive && relay.hostReportedCaps)
        else { return }
        let updated = stored.withCaps(mask)
        // Keychain persistence is best-effort; the in-memory grant still updates.
        _ = try? gateway?.updateCaps(mask, for: stored)
        if stored.capsMask != updated.capsMask {
            hosts = CapabilityReconciler.replacing(updated, in: hosts)
        }
        if isActive {
            activeHost = updated
            relay.refreshCaps(updated)
        }
    }

    /// Pulls the gateway's mirrored grants (e.g. after the Mac changed them).
    func refreshCapabilities() async {
        guard let gateway, gateway.workspaceID != nil else { return }
        let original = scope
        guard let devices = try? await gateway.devices(), original == scope else { return }
        for updated in CapabilityReconciler.changes(for: hosts, devices: devices) {
            applyCaps(updated.capsMask, for: updated, source: .gateway)
        }
    }

    private func configureSpawner() {
        spawner.send = { [weak self] operation in
            guard let self else { throw RelayFailure.disconnected }
            try await self.relay.spawn(operation)
        }
        spawner.deliver = { [weak self] session, bytes in
            guard let self, self.relay.permits(.pty(bytes), in: session) else { return false }
            do {
                try await self.relay.send(.pty(bytes), to: session)
                return true
            } catch {
                return false
            }
        }
        spawner.canDeliverPrompt = { [weak self] in self?.relay.caps.contains(.ptyWrite) ?? false }
        spawner.onCheckStatus = { [weak self] in
            await self?.relay.refreshHostCatalog()
            await self?.refreshCapabilities()
        }
        spawnObservation = relay.$sessions.sink { [weak self] sessions in
            self?.spawner.observe(sessions)
        }
    }

    func revoke(_ deviceID: String) async throws -> Revocation {
        guard let gateway else { throw GatewayError.signInRequired }
        let result = try await gateway.revoke(deviceID: deviceID)
        guard self.gateway === gateway else { throw CancellationError() }
        if activeHost?.id == deviceID {
            spawner.forceReset()
            relay.disconnect()
            activeHost = nil
            path = []
        }
        hosts = try gateway.bindings()
        if activeHost == nil, let host = hosts.last { select(host) }
        return result
    }

    func refresh() async {
        guard let gateway, gateway.workspaceID != nil, resolving == nil, !refreshing else { return }
        let original = scope
        refreshing = true
        defer { if original == scope { refreshing = false } }
        do {
            let next = try await gateway.attention()
            guard original == scope, !Task.isCancelled else { return }
            requests = next
            hasLoadedRequests = true
            refreshError = nil
            uncertain.removeAll()
            syncNotifications()
        } catch {
            if original == scope && !Task.isCancelled { refreshError = gatewayProblem(error) }
        }
    }

    func resolve(_ request: AttentionRequest, choice: String, option: String? = nil, note: String? = nil) async {
        guard let gateway, resolving == nil, !refreshing, refreshError == nil, requests.contains(request),
              !uncertain.contains(request.id), request.canDecide else {
            problem = "This request changed. Review it again before responding."
            return
        }
        let original = scope
        resolving = request.id
        defer {
            if scope == original {
                resolving = nil
                syncNotifications()
            }
        }
        do {
            let result = try await gateway.resolve(request, choice: choice, optionID: option, steeringNote: note)
            guard original == scope, let i = requests.firstIndex(of: request) else { return }
            requests[i] = result
        } catch {
            guard original == scope else { return }
            uncertain.insert(request.id)
            problem = "Delivery is uncertain. Check the request status before trying again."
        }
    }

    @discardableResult
    func send(_ command: EdithRelaySession.Command, to session: LiveSession) async -> Bool {
        do {
            try await relay.send(command, to: session)
            return true
        } catch {
            problem = "Couldn’t confirm delivery. Check your connection and the session on your Mac."
            return false
        }
    }

    struct Approval: Identifiable {
        let id: String
        let detail: String
        let confirm: () async -> Void
    }

    private struct AlertItem {
        let kind: NotificationManager.Kind
        let destination: Destination
        let detail: String
        let respond: (GateChoice) async -> Void
    }

    private var alerts: [String: AlertItem] {
        guard let workspace = gateway?.workspaceID else { return [:] }
        var items = [String: AlertItem]()
        func identifier(_ fields: [String]) -> String {
            let values = [gatewayURL, String(workspace)] + fields
            return Data(SHA256.hash(data: Data(values.joined(separator: "\u{0}").utf8))).gatewayHex
        }
        for request in pending where refreshError == nil && request.canDecide && !uncertain.contains(request.id) {
            let kind: NotificationManager.Kind = request.kind == "question" ? .question :
                (request.interactiveOptions.isEmpty ? .permission : .review)
            let id = identifier([request.id, request.operationDigest ?? "", kind.rawValue])
            items[id] = AlertItem(kind: kind, destination: .request(request.id), detail: request.operationText) {
                [weak self] choice in
                switch choice {
                case .approve: await self?.resolve(request, choice: "approve")
                case .deny: await self?.resolve(request, choice: "deny")
                case let .reply(text): await self?.resolve(request, choice: "approve", option: "custom", note: text)
                }
            }
        }
        guard let activeHost else { return items }
        for session in relay.sessions {
            for gate in session.gates where relay.permits(.decide(gate, .deny), in: session) {
                let id = identifier([activeHost.id, session.id, String(session.epoch), gate.id,
                                     String(gate.bootEpoch), Data(gate.digest).gatewayHex])
                let kind: NotificationManager.Kind = gate.kind == "Question" ? .question :
                    (gate.kind == "Permission" && gate.taint.isEmpty ? .permission : .review)
                items[id] = AlertItem(kind: kind, destination: .session(session.id, session.epoch),
                                      detail: gate.summary) { [weak self] choice in
                    await self?.send(.decide(gate, choice), to: session)
                }
            }
        }
        return items
    }

    func syncNotifications() {
        let current = alerts
        let keys = Set(current.keys)
        notifications.remove(ids: Array(notified.subtracting(keys)))
        notified.formIntersection(keys)
        guard [.authorized, .provisional, .ephemeral].contains(notifications.authorizationStatus) else { return }
        for (id, item) in current where notified.insert(id).inserted {
            Task { [weak self] in
                guard let self, self.notified.contains(id) else { return }
                await self.notifications.schedule(id: id, kind: item.kind)
            }
        }
    }

    func syncAPNsRegistration() async {
        guard let gateway, let workspaceID = gateway.workspaceID,
              let token = notifications.deviceToken else { return }
        let env = NotificationManager.apnsEnvironment
        let key = "\(gatewayURL)|\(workspaceID)|\(token)|\(env)"
        guard key != lastRegisteredAPNsKey else { return }
        let original = scope
        do {
            let configured = try await gateway.registerAPNsDevice(token: token, environment: env)
            guard original == scope else { return }
            lastRegisteredAPNsKey = key
            notifications.setPushRegistered(configured, note: configured ? nil : "Server APNs is not configured yet.")
        } catch {
            guard original == scope else { return }
            notifications.setPushRegistered(false, note: "Couldn’t register this iPhone for push alerts.")
        }
    }

    private func handleRemote(_ requestID: String, _ kind: NotificationManager.Kind,
                              _ action: NotificationManager.Action) async {
        if !refreshing { await refresh() }
        guard let request = requests.first(where: { $0.id == requestID }) else {
            problem = "This request is no longer available. Check the latest session on your Mac."
            return
        }
        path = [.request(requestID)]
        switch (kind, action) {
        case (.permission, .deny):
            await resolve(request, choice: "deny")
        case (.permission, .approve):
            approval = Approval(id: requestID, detail: request.operationText) { [weak self] in
                guard let self, let current = self.requests.first(where: { $0.id == requestID }),
                      current.canDecide else { return }
                await self.resolve(current, choice: "approve")
            }
        case let (.question, .reply(text)):
            await resolve(request, choice: "approve", option: "custom", note: text)
        default:
            break
        }
    }

    private func handle(_ id: String, _ action: NotificationManager.Action) async {
        // On cold launch, resolve opaque notification identifiers against
        // freshly authorized data. Never sign anything from a push payload.
        if !refreshing { await refresh() }
        guard let item = alerts[id] else {
            problem = "This request is no longer available. Check the latest session on your Mac."
            return
        }
        path = [item.destination]
        switch (item.kind, action) {
        case (.permission, .deny): await item.respond(.deny)
        case (.permission, .approve):
            // The lock screen never includes the operation. Show it before consent.
            approval = Approval(id: id, detail: item.detail) { [weak self] in
                guard let current = self?.alerts[id], current.kind == .permission else { return }
                await current.respond(.approve)
            }
        case let (.question, .reply(text)): await item.respond(.reply(text))
        default: break
        }
    }

    #if DEBUG
    func installForTesting(
        gateway: GatewayClient? = nil,
        hosts: [HostBinding] = [],
        activeHost: HostBinding? = nil,
        requests: [AttentionRequest] = [],
        refreshError: String? = nil,
        hasLoadedRequests: Bool = true
    ) {
        scope = UUID()
        relay.disconnect()
        spawner.forceReset()
        path = []
        approval = nil
        problem = nil
        self.gateway = gateway
        self.hosts = hosts
        self.activeHost = activeHost
        self.requests = requests
        self.refreshError = refreshError
        self.hasLoadedRequests = hasLoadedRequests
        self.refreshing = false
        self.resolving = nil
        self.uncertain.removeAll()
    }
    #endif
}
