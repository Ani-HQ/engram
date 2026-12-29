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
    @Published private(set) var refreshErrorTone: StatusTone = .danger
    @Published private(set) var capsRefreshError: String?
    @Published private(set) var cloudHosts: [CloudHostRecord] = []
    @Published private(set) var cloudHostsRunnerConfigured = false
    @Published private(set) var cloudHostsLoading = false
    @Published private(set) var cloudHostsError: String?
    @Published var handoffs: [RemoteHandoff] = []
    @Published var handoffError: String?
    @Published var handoffInFlight = false
    @Published private(set) var uncertain: Set<String> = []
    @Published var path: [Destination] = [] {
        didSet {
            clearNotificationsForFocusedDestination()
        }
    }
    @Published var problem: String?
    @Published var approval: Approval?
    private(set) var isAppActive = false
    private var notified = Set<String>()
    private var lastRegisteredAPNsKey: String?
    private var scope = UUID()
    private var refreshTask: Task<Void, Never>?
    private var capsTask: Task<String?, Never>?
    private var resolveTask: Task<Bool, Never>?
    private var capsGeneration: UInt64 = 0
    private var requestsGeneration: UInt64 = 0
    private var cloudHostsGeneration: UInt64 = 0
    private var handoffsReadGeneration: UInt64 = 0
    private var handoffMutationToken: UInt64 = 0
    private var handoffPollTask: Task<Void, Never>?
    private var fetchedRequestsByID: [String: AttentionRequest] = [:]
    private var requestGenerations: [String: UInt64] = [:]
    @Published private var composerDrafts: [String: String] = [:]
    @Published private(set) var messagePresentations: [String: MessagePresentation] = [:]
    private var messagePresentationOrder: [String] = []
    private var inFlightPresentationKeys: Set<String> = []
    private static let maxCachedPresentations = 128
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
        if text.isEmpty {
            guard composerDrafts[key] != nil else { return }
            composerDrafts.removeValue(forKey: key)
        } else {
            guard composerDrafts[key] != text else { return }
            composerDrafts[key] = text
        }
    }

    init() {
        relay.onGatesChanged = { [weak self] in self?.syncNotifications() }
        relay.onHostCaps = { [weak self] binding in self?.applyCaps(binding.capsMask, for: binding, source: .host) }
        relay.onSpawnResult = { [weak self] result in self?.spawner.handle(result) }
        configureSpawner()
        notifications.onAction = { [weak self] id, requestID, action in await self?.handle(id, requestID: requestID, action) }
        notifications.onDeviceToken = { [weak self] _, _ in await self?.syncAPNsRegistration() }
        notifications.onRemoteAction = { [weak self] id, kind, action in await self?.handleRemote(id, kind, action) }
        notifications.shouldSuppressPresentation = { [weak self] notification in
            self?.shouldSuppressNotificationPresentation(notification) ?? false
        }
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
        capsTask?.cancel()
        capsTask = nil
        resolveTask?.cancel()
        resolveTask = nil
        capsGeneration &+= 1
        requestsGeneration &+= 1
        cloudHostsGeneration &+= 1
        handoffsReadGeneration &+= 1
        handoffMutationToken &+= 1
        handoffPollTask?.cancel()
        handoffPollTask = nil
        fetchedRequestsByID.removeAll()
        requestGenerations.removeAll()
        path = []
        approval = nil
        requests = []
        moreRequests = false
        moreReported = false
        hasLoadedRequests = false
        refreshing = false
        resolving = nil
        refreshError = nil
        refreshErrorTone = .danger
        capsRefreshError = nil
        cloudHosts = []
        cloudHostsRunnerConfigured = false
        cloudHostsLoading = false
        cloudHostsError = nil
        handoffs = []
        handoffError = nil
        handoffInFlight = false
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

    // MARK: - Cloud & SSH Hosts

    func refreshCloudHosts() async {
        guard let gateway, gateway.workspaceID != nil else {
            cloudHosts = []
            cloudHostsRunnerConfigured = false
            cloudHostsLoading = false
            cloudHostsError = nil
            return
        }
        let original = scope
        cloudHostsGeneration &+= 1
        let gen = cloudHostsGeneration
        cloudHostsLoading = true
        defer {
            if original == scope, gen == cloudHostsGeneration {
                cloudHostsLoading = false
            }
        }
        do {
            let response = try await gateway.cloudHosts()
            guard original == scope, gen == cloudHostsGeneration, !Task.isCancelled else { return }
            cloudHostsRunnerConfigured = response.runnerConfigured
            cloudHosts = response.hosts
            cloudHostsError = nil
        } catch {
            guard original == scope, gen == cloudHostsGeneration, !Task.isCancelled else { return }
            cloudHostsError = gatewayProblem(error)
        }
    }

    @discardableResult
    func createCloudHost(
        label: String,
        provider: String,
        region: String? = nil,
        repoUrl: String? = nil,
        idleTimeoutSec: Int? = nil
    ) async -> CloudHostMutationResponse? {
        guard let gateway, gateway.workspaceID != nil else {
            cloudHostsError = GatewayError.signInRequired.localizedDescription
            return nil
        }
        let original = scope
        cloudHostsGeneration &+= 1
        let gen = cloudHostsGeneration
        do {
            let response = try await gateway.createCloudHost(
                label: label,
                provider: provider,
                region: region,
                repoUrl: repoUrl,
                idleTimeoutSec: idleTimeoutSec
            )
            guard original == scope, gen == cloudHostsGeneration, !Task.isCancelled else { return nil }
            if let configured = response.runnerConfigured {
                cloudHostsRunnerConfigured = configured
            }
            let merged = response.host.withProvisioning(
                mode: response.provisioningMode,
                instructions: response.instructions
            )
            upsertCloudHost(merged)
            cloudHostsError = nil
            return response
        } catch {
            guard original == scope, !Task.isCancelled else { return nil }
            cloudHostsError = gatewayProblem(error)
            return nil
        }
    }

    @discardableResult
    func wakeCloudHost(_ id: String) async -> Bool {
        guard let gateway, gateway.workspaceID != nil else {
            cloudHostsError = GatewayError.signInRequired.localizedDescription
            return false
        }
        let original = scope
        cloudHostsGeneration &+= 1
        let gen = cloudHostsGeneration
        do {
            let response = try await gateway.wakeCloudHost(id: id)
            guard original == scope, gen == cloudHostsGeneration, !Task.isCancelled else { return false }
            let merged = response.host.withProvisioning(
                mode: response.provisioningMode,
                instructions: response.instructions
            )
            upsertCloudHost(merged)
            cloudHostsError = nil
            return true
        } catch {
            guard original == scope, !Task.isCancelled else { return false }
            cloudHostsError = gatewayProblem(error)
            return false
        }
    }

    @discardableResult
    func sleepCloudHost(_ id: String) async -> Bool {
        guard let gateway, gateway.workspaceID != nil else {
            cloudHostsError = GatewayError.signInRequired.localizedDescription
            return false
        }
        let original = scope
        cloudHostsGeneration &+= 1
        let gen = cloudHostsGeneration
        do {
            let response = try await gateway.sleepCloudHost(id: id)
            guard original == scope, gen == cloudHostsGeneration, !Task.isCancelled else { return false }
            let merged = response.host.withProvisioning(
                mode: response.provisioningMode,
                instructions: response.instructions
            )
            upsertCloudHost(merged)
            cloudHostsError = nil
            return true
        } catch {
            guard original == scope, !Task.isCancelled else { return false }
            cloudHostsError = gatewayProblem(error)
            return false
        }
    }

    @discardableResult
    func terminateCloudHost(_ id: String) async -> Bool {
        guard let gateway, gateway.workspaceID != nil else {
            cloudHostsError = GatewayError.signInRequired.localizedDescription
            return false
        }
        let original = scope
        cloudHostsGeneration &+= 1
        let gen = cloudHostsGeneration
        do {
            let ok = try await gateway.terminateCloudHost(id: id)
            guard original == scope, gen == cloudHostsGeneration, !Task.isCancelled else { return false }
            if ok {
                cloudHosts.removeAll { $0.id == id }
                cloudHostsError = nil
            }
            return ok
        } catch {
            guard original == scope, !Task.isCancelled else { return false }
            cloudHostsError = gatewayProblem(error)
            return false
        }
    }

    private func upsertCloudHost(_ host: CloudHostRecord) {
        if let index = cloudHosts.firstIndex(where: { $0.id == host.id }) {
            cloudHosts[index] = host
        } else {
            cloudHosts.insert(host, at: 0)
        }
    }

    // MARK: - Session Handoffs

    var activeHandoffs: [RemoteHandoff] {
        handoffs.filter(\.isActive)
    }

    func handoffDestinationHost(for targetHostId: String) -> HostBinding? {
        if let direct = hosts.first(where: { $0.hostID == targetHostId }) {
            return direct
        }
        if let cloud = cloudHosts.first(where: { $0.id == targetHostId || $0.hostId == targetHostId }),
           let relayHostId = cloud.hostId {
            return hosts.first(where: { $0.hostID == relayHostId })
        }
        return nil
    }

    func stopHandoffPolling() {
        handoffPollTask?.cancel()
        handoffPollTask = nil
    }

    private func scheduleHandoffPollingIfNeeded() {
        let needsPoll = handoffs.contains(where: \.isInProgress)
        guard needsPoll, gateway?.workspaceID != nil else {
            stopHandoffPolling()
            return
        }
        guard handoffPollTask == nil else { return }
        let original = scope
        handoffPollTask = Task { @MainActor [weak self] in
            defer {
                if let self, self.scope == original {
                    self.handoffPollTask = nil
                }
            }
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                guard !Task.isCancelled, let self, self.scope == original else { return }
                guard self.handoffs.contains(where: \.isInProgress),
                      self.gateway?.workspaceID != nil else { return }
                await self.refreshHandoffs()
                guard self.handoffs.contains(where: \.isInProgress) else { return }
            }
        }
    }

    func refreshHandoffs() async {
        guard let gateway, gateway.workspaceID != nil else {
            handoffs = []
            handoffError = nil
            stopHandoffPolling()
            return
        }
        let original = scope
        handoffsReadGeneration &+= 1
        let gen = handoffsReadGeneration
        do {
            let fetched = try await gateway.listHandoffs()
            guard original == scope, gen == handoffsReadGeneration, !Task.isCancelled else { return }
            handoffs = fetched
            handoffError = nil
            scheduleHandoffPollingIfNeeded()
        } catch {
            guard original == scope, gen == handoffsReadGeneration, !Task.isCancelled else { return }
            handoffError = gatewayProblem(error)
        }
    }

    @discardableResult
    func handoffSession(
        session: LiveSession,
        targetHostId: String,
        summary: String? = nil
    ) async -> RemoteHandoff? {
        guard let gateway, gateway.workspaceID != nil else {
            handoffError = GatewayError.signInRequired.localizedDescription
            return nil
        }
        guard let sourceHostId = activeHost?.hostID, !sourceHostId.isEmpty else {
            handoffError = "Connect a source host before handing off a session."
            return nil
        }
        guard let harness = Self.canonicalHandoffHarness(from: session.displayTitle) else {
            handoffError = "Handoff is supported for Claude Code, Codex, and Gemini CLI sessions only."
            return nil
        }
        let cleanTarget = targetHostId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTarget.isEmpty else {
            handoffError = "Select a destination host."
            return nil
        }
        let original = scope
        handoffMutationToken &+= 1
        let token = handoffMutationToken
        handoffInFlight = true
        handoffError = nil
        defer {
            if original == scope, token == handoffMutationToken {
                handoffInFlight = false
            }
        }
        let rawRepo = (session.repo ?? session.gates.compactMap(\.shortRepoName).first)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let repoName = (rawRepo?.isEmpty == false) ? rawRepo : nil
        let cleanSummary = summary?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedSummary = (cleanSummary?.isEmpty == false) ? cleanSummary : nil
        do {
            let handoff = try await gateway.createHandoff(
                sourceHostId: sourceHostId,
                targetHostId: cleanTarget,
                sourceSessionId: session.id,
                harness: harness,
                repoName: repoName,
                gitBranch: nil,
                contextSummary: resolvedSummary,
                resumePrompt: resolvedSummary
            )
            guard original == scope, token == handoffMutationToken, !Task.isCancelled else { return nil }
            if let index = handoffs.firstIndex(where: { $0.id == handoff.id }) {
                handoffs[index] = handoff
            } else {
                handoffs.insert(handoff, at: 0)
            }
            handoffError = nil
            scheduleHandoffPollingIfNeeded()
            return handoff
        } catch {
            guard original == scope, token == handoffMutationToken, !Task.isCancelled else { return nil }
            handoffError = gatewayProblem(error)
            return nil
        }
    }

    static func canonicalHandoffHarness(from label: String) -> String? {
        let lower = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower == "claude" || lower == "claude-code" || lower.contains("claude") { return "claude-code" }
        if lower == "codex" || lower.contains("codex") { return "codex" }
        if lower == "gemini" || lower == "gemini-cli" || lower.contains("gemini") { return "gemini-cli" }
        return nil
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
    /// Coalesces overlapping requests onto a shared task so racing callers all
    /// observe the same result or error description.
    @discardableResult
    func refreshCapabilities() async -> String? {
        guard let gateway, gateway.workspaceID != nil else { return nil }
        if let existing = capsTask {
            return await existing.value
        }
        let original = scope
        capsGeneration &+= 1
        let gen = capsGeneration
        let task = Task<String?, Never> { @MainActor [weak self] in
            defer {
                if let self, original == self.scope, gen == self.capsGeneration {
                    self.capsTask = nil
                }
            }
            do {
                let devices = try await gateway.devices()
                guard let self, original == self.scope, gen == self.capsGeneration, !Task.isCancelled else { return nil }
                self.capsRefreshError = nil
                for updated in CapabilityReconciler.changes(for: self.hosts, devices: devices) {
                    self.applyCaps(updated.capsMask, for: updated, source: .gateway)
                }
                return nil
            } catch {
                guard let self, original == self.scope, gen == self.capsGeneration, !Task.isCancelled else { return nil }
                let message = gatewayProblem(error)
                self.capsRefreshError = message
                return message
            }
        }
        capsTask = task
        return await task.value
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
        guard let gateway, gateway.workspaceID != nil else { return }
        if resolving != nil {
            if let existingResolve = resolveTask {
                _ = await existingResolve.value
            } else {
                return
            }
        }
        guard self.gateway === gateway, resolving == nil else { return }
        if let existing = refreshTask {
            await existing.value
            return
        }
        let original = scope
        requestsGeneration &+= 1
        let gen = requestsGeneration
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
                let inboxIDs = Set(inbox.requests.map(\.id))
                var nextFetched = self.fetchedRequestsByID.filter { id, _ in
                    if inboxIDs.contains(id) { return true }
                    if (self.requestGenerations[id] ?? 0) > gen { return true }
                    let truncatedForKind = id.hasPrefix("erp_") ? inbox.moreReported : inbox.moreRequests
                    if truncatedForKind { return true }
                    self.requestGenerations[id] = gen
                    return false
                }
                var merged: [AttentionRequest] = []
                merged.reserveCapacity(inbox.requests.count)
                var refreshedIDs = Set<String>()
                for req in inbox.requests {
                    if let existingGen = self.requestGenerations[req.id],
                       existingGen > gen,
                       let newer = nextFetched[req.id] {
                        merged.append(newer)
                    } else {
                        merged.append(req)
                        nextFetched[req.id] = req
                        self.requestGenerations[req.id] = gen
                        refreshedIDs.insert(req.id)
                    }
                }
                for (id, req) in nextFetched where !inboxIDs.contains(id) {
                    merged.append(req)
                }
                self.fetchedRequestsByID = nextFetched
                self.requests = merged
                self.moreRequests = inbox.moreRequests
                self.moreReported = inbox.moreReported
                self.hasLoadedRequests = true
                self.refreshError = nil
                self.refreshErrorTone = .danger
                self.uncertain.subtract(refreshedIDs)
                self.uncertain = self.uncertain.filter { id in
                    if (self.requestGenerations[id] ?? 0) > gen { return true }
                    return id.hasPrefix("erp_") ? inbox.moreReported : inbox.moreRequests
                }
                self.syncNotifications()
            } catch {
                if let self, original == self.scope && !Task.isCancelled {
                    self.refreshError = gatewayProblem(error)
                    self.refreshErrorTone = (error as? URLError)?.code == .timedOut ? .warning : .danger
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
        requestsGeneration &+= 1
        let gen = requestsGeneration
        do {
            let fetched = try await gateway.attentionRequest(id: id)
            guard original == scope, !Task.isCancelled else { return (nil, nil) }
            if (requestGenerations[fetched.id] ?? 0) <= gen {
                requestGenerations[fetched.id] = gen
                fetchedRequestsByID[fetched.id] = fetched
                if let index = requests.firstIndex(where: { $0.id == fetched.id }) {
                    requests[index] = fetched
                } else {
                    requests.append(fetched)
                }
                uncertain.remove(fetched.id)
                syncNotifications()
            }
            return (fetchedRequestsByID[fetched.id] ?? fetched, nil)
        } catch GatewayError.status(404) {
            guard original == scope, !Task.isCancelled else { return (nil, nil) }
            if (requestGenerations[id] ?? 0) <= gen {
                requestGenerations[id] = gen
                fetchedRequestsByID.removeValue(forKey: id)
                requests.removeAll { $0.id == id }
                uncertain.remove(id)
                syncNotifications()
            }
            return (nil, nil)
        } catch {
            guard original == scope, !Task.isCancelled else { return (nil, nil) }
            return (nil, gatewayProblem(error))
        }
    }

    @discardableResult
    func resolve(_ request: AttentionRequest, choice: String, option: String? = nil, note: String? = nil) async -> Bool {
        await resolveAttempt(request, choice: choice, option: option, note: note, updateProblem: true).ok
    }

    private func resolveAttempt(
        _ request: AttentionRequest,
        choice: String,
        option: String? = nil,
        note: String? = nil,
        updateProblem: Bool
    ) async -> (ok: Bool, error: String?) {
        if let existing = refreshTask {
            await existing.value
        }
        guard let gateway, resolving == nil, refreshError == nil, requests.contains(request),
              !uncertain.contains(request.id), request.canDecide else {
            let message = "This request changed. Review it again before responding."
            if updateProblem { problem = message }
            return (false, message)
        }
        // Validate locally before sending so unsupported choices never mark delivery uncertain.
        guard (try? request.decisionBody(choice: choice, optionID: option, steeringNote: note)) != nil else {
            let message = "This action requires reviewing the full request."
            if updateProblem { problem = message }
            return (false, message)
        }
        let original = scope
        resolving = request.id
        let task = Task<(Bool, String?), Never> { @MainActor [weak self] in
            guard let self else { return (false, "This request is no longer available.") }
            defer {
                if self.scope == original {
                    self.resolving = nil
                    self.resolveTask = nil
                    self.syncNotifications()
                }
            }
            do {
                let result = try await gateway.resolve(request, choice: choice, optionID: option, steeringNote: note)
                guard original == self.scope else { return (false, "This request is no longer available.") }
                self.requestsGeneration &+= 1
                let gen = self.requestsGeneration
                self.requestGenerations[result.id] = gen
                self.fetchedRequestsByID[result.id] = result
                if let i = self.requests.firstIndex(where: { $0.id == result.id }) {
                    self.requests[i] = result
                } else {
                    self.requests.append(result)
                }
                return (true, nil)
            } catch {
                guard original == self.scope else { return (false, "This request is no longer available.") }
                self.requestsGeneration &+= 1
                self.requestGenerations[request.id] = self.requestsGeneration
                self.uncertain.insert(request.id)
                let message = "Delivery is uncertain. Check the request status before trying again."
                if updateProblem { self.problem = message }
                return (false, message)
            }
        }
        resolveTask = Task { await task.value.0 }
        return await task.value
    }

    @discardableResult
    func send(_ command: EdithRelaySession.Command, to session: LiveSession) async -> Bool {
        await sendAttempt(command, to: session, updateProblem: true) == nil
    }

    private func sendAttempt(
        _ command: EdithRelaySession.Command,
        to session: LiveSession,
        updateProblem: Bool
    ) async -> String? {
        do {
            try await relay.send(command, to: session)
            return nil
        } catch {
            let message = "Couldn’t confirm delivery. Check your connection and the session on your Mac."
            if updateProblem { problem = message }
            return message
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
        let requestID: String?
        let respond: (GateChoice, Bool) async -> String?
    }

    private func alertIdentifier(_ fields: [String], workspace: Int) -> String {
        let values = [gatewayURL, String(workspace)] + fields
        return Data(SHA256.hash(data: Data(values.joined(separator: "\u{0}").utf8))).gatewayHex
    }

    private var gatewayAlerts: [String: AlertItem] {
        guard let workspace = gateway?.workspaceID else { return [:] }
        var items = [String: AlertItem]()
        for request in pending where refreshError == nil && request.canDecide && !uncertain.contains(request.id) {
            let kind: NotificationManager.Kind = request.kind == "question" ? .question :
                (request.interactiveOptions.isEmpty ? .permission : .review)
            let id = alertIdentifier([request.id, request.operationDigest ?? "", kind.rawValue], workspace: workspace)
            items[id] = AlertItem(kind: kind, destination: .request(request.id), detail: request.operationText, requestID: request.id) {
                [weak self] choice, updateProblem in
                guard let self else { return "This request is no longer available." }
                switch choice {
                case .approve: return await self.resolveAttempt(request, choice: "approve", updateProblem: updateProblem).error
                case .deny: return await self.resolveAttempt(request, choice: "deny", updateProblem: updateProblem).error
                case let .reply(text): return await self.resolveAttempt(request, choice: "approve", option: "custom", note: text, updateProblem: updateProblem).error
                }
            }
        }
        return items
    }

    func setAppActive(_ active: Bool) {
        isAppActive = active
        if active {
            clearNotificationsForFocusedDestination()
        }
    }

    private func isDestinationInFocusOnPhone(_ destination: Destination) -> Bool {
        isAppActive && path.last == destination
    }

    private func clearNotificationsForFocusedDestination() {
        guard isAppActive, let focused = path.last else { return }
        let matchingIDs = alerts.compactMap { id, item in
            item.destination == focused ? id : nil
        }
        if !matchingIDs.isEmpty {
            notifications.remove(ids: matchingIDs)
        }
    }

    private func shouldSuppressNotificationPresentation(_ notification: UNNotification) -> Bool {
        guard isAppActive, let focused = path.last else { return false }
        let request = notification.request
        let userInfo = request.content.userInfo
        if let edith = userInfo["edith"] as? [AnyHashable: Any],
           let requestId = edith["requestId"] as? String,
           !requestId.isEmpty {
            if focused == .request(requestId) { return true }
            if case .session(let openSessionID, _) = focused,
               let req = requests.first(where: { $0.id == requestId }),
               let reqSession = req.sessionId,
               !reqSession.isEmpty,
               relay.sessions.contains(where: { $0.id == openSessionID && ($0.id == reqSession || $0.gates.contains(where: { $0.id == requestId })) }) {
                return true
            }
        }
        if let requestID = userInfo["requestID"] as? String, !requestID.isEmpty, focused == .request(requestID) {
            return true
        }
        if request.identifier.hasPrefix("edith.pending.") {
            let alertID = String(request.identifier.dropFirst("edith.pending.".count))
            if let item = alerts[alertID], item.destination == focused {
                return true
            }
        }
        return false
    }

    private var relayAlerts: [String: AlertItem] {
        guard let workspace = gateway?.workspaceID, let activeHost else { return [:] }
        var items = [String: AlertItem]()
        for session in relay.sessions {
            // Skip buzzing the phone when this exact agent is actively focused on the Mac.
            if session.liveActivity?.macFocused == true { continue }
            for gate in session.gates where relay.permits(.decide(gate, .deny), in: session) {
                let id = alertIdentifier([activeHost.id, session.id, String(session.epoch), gate.id,
                                          String(gate.bootEpoch), Data(gate.digest).gatewayHex], workspace: workspace)
                let kind: NotificationManager.Kind = gate.kind == "Question" ? .question :
                    (gate.kind == "Permission" && gate.taint.isEmpty ? .permission : .review)
                items[id] = AlertItem(kind: kind, destination: .session(session.id, session.epoch),
                                      detail: gate.summary, requestID: nil) { [weak self] choice, updateProblem in
                    guard let self else { return "This request is no longer available." }
                    return await self.sendAttempt(.decide(gate, choice), to: session, updateProblem: updateProblem)
                }
            }
        }
        return items
    }

    /// Returns true if a live relay gate is already represented by a pending gateway
    /// `AttentionRequest` (which already delivers via APNs or `gatewayAlerts`), preventing
    /// duplicate local notifications for the same underlying prompt.
    func relayGateCoveredByPendingGatewayRequest(session: LiveSession, gate: SessionGate) -> Bool {
        let gateRepo = gate.shortRepoName?.lowercased()
        let gateHeadline = gate.displayHeadline.lowercased()
        for req in pending {
            if let reqSid = req.sessionId, !reqSid.isEmpty, reqSid == session.id {
                return true
            }
            let sameProduct = req.productDisplayName.caseInsensitiveCompare(session.displayTitle) == .orderedSame
            if !sameProduct { continue }
            if let gateRepo, !gateRepo.isEmpty,
               let reqProj = req.project?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
               !reqProj.isEmpty,
               reqProj == gateRepo || reqProj.hasSuffix("/\(gateRepo)") {
                return true
            }
            let reqHeadline = req.displayHeadline.lowercased()
            if !gateHeadline.isEmpty && !reqHeadline.isEmpty &&
                (gateHeadline.contains(reqHeadline.prefix(32)) || reqHeadline.contains(gateHeadline.prefix(32))) {
                return true
            }
        }
        return false
    }

    private var localNotificationTargets: [String: AlertItem] {
        var targets: [String: AlertItem] = [:]
        // When APNs push is active, the gateway already delivers push alerts for every pending
        // gateway request — never schedule a second duplicate local notification for them.
        if !notifications.isPushActive {
            for (id, item) in gatewayAlerts {
                targets[id] = item
            }
        }
        guard let workspace = gateway?.workspaceID, let activeHost else { return targets }
        for session in relay.sessions {
            if session.liveActivity?.macFocused == true { continue }
            // When APNs push is active, non-PTY session gates (which originate from engramd's
            // local/cloud permission tickets) already deliver via APNs before the 15s inbox poll
            // completes — only schedule local alerts for pure LivePty gates that bypass Gateway.
            if notifications.isPushActive && session.tier != "LivePty" {
                continue
            }
            for gate in session.gates where relay.permits(.decide(gate, .deny), in: session) {
                // Skip scheduling a local relay alert when a pending gateway request already
                // covers this gate (either via APNs push or via `gatewayAlerts` above).
                if relayGateCoveredByPendingGatewayRequest(session: session, gate: gate) {
                    continue
                }
                let id = alertIdentifier([activeHost.id, session.id, String(session.epoch), gate.id,
                                          String(gate.bootEpoch), Data(gate.digest).gatewayHex], workspace: workspace)
                let kind: NotificationManager.Kind = gate.kind == "Question" ? .question :
                    (gate.kind == "Permission" && gate.taint.isEmpty ? .permission : .review)
                targets[id] = AlertItem(kind: kind, destination: .session(session.id, session.epoch),
                                        detail: gate.summary, requestID: nil) { [weak self] choice, updateProblem in
                    guard let self else { return "This request is no longer available." }
                    return await self.sendAttempt(.decide(gate, choice), to: session, updateProblem: updateProblem)
                }
            }
        }
        return targets
    }

    private var alerts: [String: AlertItem] {
        gatewayAlerts.merging(relayAlerts) { _, relay in relay }
    }

    func syncNotifications() {
        let current = localNotificationTargets
        let keys = Set(current.keys)
        notifications.remove(ids: Array(notified.subtracting(keys)))
        notified.formIntersection(keys)
        guard [.authorized, .provisional, .ephemeral].contains(notifications.authorizationStatus) else { return }
        for (id, item) in current where notified.insert(id).inserted {
            // Suppress local phone notification when this agent/request is already open in focus.
            if isDestinationInFocusOnPhone(item.destination) {
                continue
            }
            Task { [weak self] in
                guard let self, self.notified.contains(id) else { return }
                await self.notifications.schedule(id: id, kind: item.kind, requestID: item.requestID)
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
        if let pendingResolve = resolveTask { _ = await pendingResolve.value }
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
            // Interactive permissions must be reviewed in full; never attempt a generic deny POST.
            guard request.canDecide, request.kind == "permission", request.interactiveOptions.isEmpty else {
                return
            }
            await resolve(request, choice: "deny")
        case (.permission, .approve):
            guard request.canDecide, request.kind == "permission", request.interactiveOptions.isEmpty else {
                return
            }
            approval = Approval(id: requestID, detail: request.operationText) { [weak self] in
                guard let self else { return "This request is no longer available." }
                if let pendingResolve = self.resolveTask { _ = await pendingResolve.value }
                if let existing = self.refreshTask { await existing.value }
                if let error = self.refreshError { return error }
                guard let current = self.requests.first(where: { $0.id == requestID }),
                      current.canDecide, current.kind == "permission", current.interactiveOptions.isEmpty else {
                    return "This request changed. Review it again before responding."
                }
                let attempt = await self.resolveAttempt(current, choice: "approve", updateProblem: false)
                return attempt.ok ? nil : (attempt.error ?? "Couldn’t confirm delivery. Check the request status before trying again.")
            }
        case let (.question, .reply(text)):
            await resolve(request, choice: "approve", option: "custom", note: text)
        default:
            break
        }
    }

    private func handleRelayAlert(_ id: String, _ relayItem: AlertItem, _ action: NotificationManager.Action) async {
        path = [relayItem.destination]
        switch (relayItem.kind, action) {
        case (.permission, .deny): _ = await relayItem.respond(.deny, true)
        case (.permission, .approve):
            approval = Approval(id: id, detail: relayItem.detail) { [weak self] in
                guard let self else { return "This request is no longer available." }
                guard let current = self.relayAlerts[id], current.kind == .permission else {
                    return "This request changed. Review it again before responding."
                }
                return await current.respond(.approve, false)
            }
        case let (.question, .reply(text)): _ = await relayItem.respond(.reply(text), true)
        default: break
        }
    }

    private func handle(_ id: String, requestID: String? = nil, _ action: NotificationManager.Action) async {
        // Check live relay gates first so a gateway attention GET failure
        // never blocks responding to an independently live relay notification.
        if let relayItem = relayAlerts[id] {
            await handleRelayAlert(id, relayItem, action)
            return
        }
        // On cold launch, resolve opaque gateway notification identifiers against
        // freshly authorized data. Never sign anything from a push payload.
        if let pendingResolve = resolveTask { _ = await pendingResolve.value }
        await refresh()
        // Re-check live relay alerts after refresh in case a gate finished replaying mid-reconnect.
        if let relayItem = relayAlerts[id] {
            await handleRelayAlert(id, relayItem, action)
            return
        }
        if let error = refreshError {
            problem = error
            return
        }
        var item = gatewayAlerts[id]
        if item == nil, let requestID, isPartialInbox {
            let fetched = await fetchRequest(id: requestID)
            if let error = fetched.error {
                path = [.request(requestID)]
                problem = error
                return
            }
            item = gatewayAlerts[id]
        }
        guard let item else {
            problem = "This request is no longer available. Check the latest session on your Mac."
            return
        }
        path = [item.destination]
        switch (item.kind, action) {
        case (.permission, .deny): _ = await item.respond(.deny, true)
        case (.permission, .approve):
            // The lock screen never includes the operation. Show it before consent.
            approval = Approval(id: id, detail: item.detail) { [weak self] in
                guard let self else { return "This request is no longer available." }
                if let pendingResolve = self.resolveTask { _ = await pendingResolve.value }
                if let existing = self.refreshTask { await existing.value }
                guard let current = self.gatewayAlerts[id], current.kind == .permission else {
                    return "This request changed. Review it again before responding."
                }
                return await current.respond(.approve, false)
            }
        case let (.question, .reply(text)): _ = await item.respond(.reply(text), true)
        default: break
        }
    }

    func presentation(for item: TranscriptItem) -> MessagePresentation? {
        messagePresentations[item.id]
    }

    func requestPresentationIfNeeded(for item: TranscriptItem, runtime: String? = nil) {
        guard item.role == .assistant,
              item.body.count >= 120,
              let gateway,
              gateway.workspaceID != nil,
              messagePresentations[item.id] == nil,
              !inFlightPresentationKeys.contains(item.id)
        else { return }
        let key = item.id
        let text = item.body
        inFlightPresentationKeys.insert(key)
        Task { [weak self] in
            let result = await gateway.structureMessage(text: text, runtime: runtime)
            guard let self else { return }
            self.inFlightPresentationKeys.remove(key)
            guard let result else { return }
            self.messagePresentations[key] = result
            self.messagePresentationOrder.append(key)
            while self.messagePresentationOrder.count > Self.maxCachedPresentations {
                let oldest = self.messagePresentationOrder.removeFirst()
                self.messagePresentations.removeValue(forKey: oldest)
            }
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
        moreReported: Bool = false,
        cloudHosts: [CloudHostRecord] = [],
        cloudHostsRunnerConfigured: Bool = false,
        cloudHostsError: String? = nil,
        handoffs: [RemoteHandoff] = [],
        handoffError: String? = nil,
        handoffInFlight: Bool = false
    ) {
        scope = UUID()
        refreshTask?.cancel()
        refreshTask = nil
        capsTask?.cancel()
        capsTask = nil
        resolveTask?.cancel()
        resolveTask = nil
        capsGeneration &+= 1
        requestsGeneration &+= 1
        cloudHostsGeneration &+= 1
        handoffsReadGeneration &+= 1
        handoffMutationToken &+= 1
        handoffPollTask?.cancel()
        handoffPollTask = nil
        fetchedRequestsByID.removeAll()
        requestGenerations.removeAll()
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
        self.refreshErrorTone = refreshError == "The gateway is taking longer than usual." ? .warning : .danger
        self.capsRefreshError = nil
        self.cloudHosts = cloudHosts
        self.cloudHostsRunnerConfigured = cloudHostsRunnerConfigured
        self.cloudHostsLoading = false
        self.cloudHostsError = cloudHostsError
        self.handoffs = handoffs
        self.handoffError = handoffError
        self.handoffInFlight = handoffInFlight
        self.hasLoadedRequests = hasLoadedRequests
        self.refreshing = false
        self.resolving = nil
        self.uncertain.removeAll()
        self.composerDrafts.removeAll()
        self.messagePresentations.removeAll()
        self.messagePresentationOrder.removeAll()
        self.inFlightPresentationKeys.removeAll()
    }
    #endif
}
