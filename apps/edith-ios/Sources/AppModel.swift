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
    @Published private(set) var moreRequests = false
    @Published private(set) var moreReported = false
    @Published private(set) var hasLoadedRequests = false
    @Published private(set) var refreshing = false
    @Published private(set) var resolving: String?
    @Published private(set) var refreshError: String?
    @Published private(set) var capsRefreshError: String?
    @Published private(set) var uncertain: Set<String> = []
    @Published var path: [Destination] = []
    @Published var problem: String?
    @Published var approval: Approval?
    private var notified = Set<String>()
    private var lastRegisteredAPNsKey: String?
    private var scope = UUID()
    private var refreshTask: Task<Void, Never>?
    private var capsGeneration: UInt64 = 0
    private var composerDrafts: [String: String] = [:]
    var pollingID: UUID { scope }

    var isPartialInbox: Bool { moreRequests || moreReported }
    var gatewayURL: String { (gateway?.baseURL ?? GatewayClient.defaultBaseURL).absoluteString }
    var pending: [AttentionRequest] { requests.filter { $0.status == "pending" } }
    var liveGates: [LiveGateItem] {
        relay.sessions.flatMap { session in
            session.gates
                .filter { relay.permits(.decide($0, .approve), in: session) }
                .map { LiveGateItem(session: session, gate: $0) }
        }
    }
    var actionableRequests: [AttentionRequest] { requests.filter(\.isActionable) }
    var passiveRequests: [AttentionRequest] { requests.filter(\.isPendingReadOnly) }
    var awaitingConfirmationRequests: [AttentionRequest] { requests.filter(\.isAwaitingConfirmation) }
    var allInboxRequests: [AttentionRequest] { requests.filter(\.includedInAllInbox) }
    var actionableCount: Int { liveGates.count + actionableRequests.count }
    var pendingCount: Int {
        liveGates.count + requests.filter(\.needsReview).count
    }

    func composerDraftKey(sessionID: String, epoch: UInt64) -> String {
        "\(gatewayURL)|\(gateway?.workspaceID ?? 0)|\(activeHost?.id ?? "")|\(sessionID)|\(epoch)"
    }

    func composerDraft(for key: String) -> String {
        composerDrafts[key] ?? ""
    }

    func setComposerDraft(_ text: String, for key: String) {
        if text.isEmpty { composerDrafts.removeValue(forKey: key) }
        else { composerDrafts[key] = text }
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
        refreshTask?.cancel()
        refreshTask = nil
        capsGeneration &+= 1
        path = []
        approval = nil
        requests = []
        moreRequests = false
        moreReported = false
        hasLoadedRequests = false
        refreshing = false
        resolving = nil
        refreshError = nil
        capsRefreshError = nil
        uncertain.removeAll()
        composerDrafts.removeAll()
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
    /// Coalesces overlapping requests by generation and returns an error description on failure.
    @discardableResult
    func refreshCapabilities() async -> String? {
        guard let gateway, gateway.workspaceID != nil else { return nil }
        let original = scope
        capsGeneration &+= 1
        let gen = capsGeneration
        do {
            let devices = try await gateway.devices()
            guard original == scope, gen == capsGeneration, !Task.isCancelled else { return nil }
            capsRefreshError = nil
            for updated in CapabilityReconciler.changes(for: hosts, devices: devices) {
                applyCaps(updated.capsMask, for: updated, source: .gateway)
            }
            return nil
        } catch {
            guard original == scope, gen == capsGeneration, !Task.isCancelled else { return nil }
            let message = gatewayProblem(error)
            capsRefreshError = message
            return message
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
            try? await self?.relay.refreshHostCatalog()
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
        guard let gateway, gateway.workspaceID != nil, resolving == nil else { return }
        if let existing = refreshTask {
            await existing.value
            return
        }
        let original = scope
        refreshing = true
        let task = Task { @MainActor [weak self] in
            defer {
                if let self, original == self.scope {
                    self.refreshing = false
                    self.refreshTask = nil
                }
            }
            do {
                let inbox = try await gateway.attention()
                guard let self, original == self.scope, !Task.isCancelled else { return }
                self.requests = inbox.requests
                self.moreRequests = inbox.moreRequests
                self.moreReported = inbox.moreReported
                self.hasLoadedRequests = true
                self.refreshError = nil
                self.uncertain.removeAll()
                self.syncNotifications()
            } catch {
                if let self, original == self.scope && !Task.isCancelled {
                    self.refreshError = gatewayProblem(error)
                }
            }
        }
        refreshTask = task
        await task.value
    }

    func fetchRequest(id: String) async -> (request: AttentionRequest?, error: String?) {
        guard let gateway, gateway.workspaceID != nil else {
            return (nil, GatewayError.signInRequired.localizedDescription)
        }
        let original = scope
        do {
            let fetched = try await gateway.attentionRequest(id: id)
            guard original == scope, !Task.isCancelled else { return (nil, nil) }
            if let index = requests.firstIndex(where: { $0.id == fetched.id }) {
                requests[index] = fetched
            } else {
                requests.append(fetched)
            }
            syncNotifications()
            return (fetched, nil)
        } catch GatewayError.status(404) {
            return (nil, nil)
        } catch {
            guard original == scope, !Task.isCancelled else { return (nil, nil) }
            return (nil, gatewayProblem(error))
        }
    }

    @discardableResult
    func resolve(_ request: AttentionRequest, choice: String, option: String? = nil, note: String? = nil) async -> Bool {
        if let existing = refreshTask {
            await existing.value
        }
        guard let gateway, resolving == nil, refreshError == nil, requests.contains(request),
              !uncertain.contains(request.id), request.canDecide else {
            problem = "This request changed. Review it again before responding."
            return false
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
            guard original == scope, let i = requests.firstIndex(of: request) else { return false }
            requests[i] = result
            return true
        } catch {
            guard original == scope else { return false }
            uncertain.insert(request.id)
            problem = "Delivery is uncertain. Check the request status before trying again."
            return false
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
        var error: String?
        let confirm: () async -> String?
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
        guard !(key == lastRegisteredAPNsKey && notifications.pushRegistered) else { return }
        let original = scope
        do {
            let configured = try await gateway.registerAPNsDevice(token: token, environment: env)
            guard original == scope else { return }
            if configured {
                lastRegisteredAPNsKey = key
                notifications.setPushRegistered(true, note: nil)
            } else {
                lastRegisteredAPNsKey = nil
                notifications.setPushRegistered(false, note: "Server APNs is not configured yet.")
            }
        } catch {
            guard original == scope else { return }
            lastRegisteredAPNsKey = nil
            notifications.setPushRegistered(false, note: "Couldn’t register this iPhone for push alerts.")
        }
    }

    private func handleRemote(_ requestID: String, _ kind: NotificationManager.Kind,
                              _ action: NotificationManager.Action) async {
        await refresh()
        if let error = refreshError {
            path = [.request(requestID)]
            problem = error
            return
        }
        var target = requests.first(where: { $0.id == requestID })
        if target == nil && isPartialInbox {
            let fetched = await fetchRequest(id: requestID)
            if let error = fetched.error {
                path = [.request(requestID)]
                problem = error
                return
            }
            target = fetched.request
        }
        guard let request = target else {
            problem = "This request is no longer available. Check the latest session on your Mac."
            return
        }
        path = [.request(requestID)]
        switch (kind, action) {
        case (.permission, .deny):
            await resolve(request, choice: "deny")
        case (.permission, .approve):
            guard request.canDecide, request.kind == "permission", request.interactiveOptions.isEmpty else {
                return
            }
            approval = Approval(id: requestID, detail: request.operationText) { [weak self] in
                guard let self else { return "This request is no longer available." }
                if let existing = self.refreshTask { await existing.value }
                if let error = self.refreshError { return error }
                guard let current = self.requests.first(where: { $0.id == requestID }),
                      current.canDecide, current.kind == "permission", current.interactiveOptions.isEmpty else {
                    return "This request changed. Review it again before responding."
                }
                let ok = await self.resolve(current, choice: "approve")
                return ok ? nil : (self.problem ?? "Couldn’t confirm delivery. Check the request status before trying again.")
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
        await refresh()
        if let error = refreshError {
            problem = error
            return
        }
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
                guard let self else { return "This request is no longer available." }
                if let existing = self.refreshTask { await existing.value }
                guard let current = self.alerts[id], current.kind == .permission else {
                    return "This request changed. Review it again before responding."
                }
                await current.respond(.approve)
                return self.problem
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
        hasLoadedRequests: Bool = true,
        moreRequests: Bool = false,
        moreReported: Bool = false
    ) {
        scope = UUID()
        refreshTask?.cancel()
        refreshTask = nil
        capsGeneration &+= 1
        relay.disconnect()
        spawner.forceReset()
        path = []
        approval = nil
        problem = nil
        self.gateway = gateway
        self.hosts = hosts
        self.activeHost = activeHost
        self.requests = requests
        self.moreRequests = moreRequests
        self.moreReported = moreReported
        self.refreshError = refreshError
        self.capsRefreshError = nil
        self.hasLoadedRequests = hasLoadedRequests
        self.refreshing = false
        self.resolving = nil
        self.uncertain.removeAll()
        self.composerDrafts.removeAll()
    }
    #endif
}
