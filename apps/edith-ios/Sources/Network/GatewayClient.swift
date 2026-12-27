import CryptoKit
import Foundation

struct RemoteDevice: Decodable, Equatable, Identifiable {
    let id, label, kind: String
    let displayProfile: String?
    let sigAlg: String?
    let hostId: String
    let capsMask: Int?
    let createdAt, revokedAt, lastSeenAt: String?
    let connected: Bool?

    init(
        id: String,
        label: String,
        kind: String,
        displayProfile: String? = nil,
        sigAlg: String? = nil,
        hostId: String,
        capsMask: Int? = nil,
        createdAt: String? = nil,
        revokedAt: String? = nil,
        lastSeenAt: String? = nil,
        connected: Bool? = nil
    ) {
        self.id = id
        self.label = label
        self.kind = kind
        self.displayProfile = displayProfile
        self.sigAlg = sigAlg
        self.hostId = hostId
        self.capsMask = capsMask
        self.createdAt = createdAt
        self.revokedAt = revokedAt
        self.lastSeenAt = lastSeenAt
        self.connected = connected
    }

    var capabilitySummary: String? {
        guard let capsMask, DeviceCapabilities.isValidReported(capsMask) else { return nil }
        let caps = DeviceCapabilities(mask: capsMask)
        if caps.contains(.ptyWrite) || caps.contains(.spawn) {
            return "Live control"
        }
        if caps.contains(.decide) && caps.contains(.steer) {
            return "Approve & steer"
        }
        if caps.contains(.decide) {
            return "View & approve"
        }
        if caps.contains(.steer) {
            return "View & steer"
        }
        return "View only"
    }

    var shortID: String {
        String(id.prefix(6)).lowercased()
    }

    func relativeStatusText(relativeTo now: Date = .now) -> String? {
        if connected == true { return "Connected" }
        if let lastSeenAt, let date = AttentionRequest.parseISO8601(lastSeenAt) {
            return "Seen " + AttentionRequest.relativeAge(from: date, relativeTo: now)
        }
        if let createdAt, let date = AttentionRequest.parseISO8601(createdAt) {
            return "Added " + AttentionRequest.relativeAge(from: date, relativeTo: now)
        }
        return nil
    }

    func metadataSegments(includeShortID: Bool = false, relativeTo now: Date = .now) -> [String] {
        var parts = [hostId]
        if let capabilitySummary { parts.append(capabilitySummary) }
        if let status = relativeStatusText(relativeTo: now) { parts.append(status) }
        if includeShortID { parts.append("#\(shortID)") }
        return parts
    }
}

struct Revocation: Decodable {
    let ok, relayRevoked, hostRevocationPending: Bool
    let revocationScope: String
}

struct CloudHostInstructions: Decodable, Equatable {
    let mode: String?
    let summary: String?
    let commands: [String]
    let docsPath: String?

    var combinedCommand: String {
        commands
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: "\n")
    }

    init(mode: String? = nil, summary: String? = nil, commands: [String] = [], docsPath: String? = nil) {
        self.mode = mode
        self.summary = summary
        self.commands = commands
        self.docsPath = docsPath
    }

    private enum CodingKeys: String, CodingKey {
        case mode, summary, commands, docsPath
    }

    init(from decoder: Decoder) throws {
        if let single = try? decoder.singleValueContainer(), let text = try? single.decode(String.self) {
            self.mode = nil
            self.summary = nil
            self.commands = text.isEmpty ? [] : [text]
            self.docsPath = nil
            return
        }
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.mode = try c.decodeIfPresent(String.self, forKey: .mode)
        self.summary = try c.decodeIfPresent(String.self, forKey: .summary)
        self.commands = try c.decodeIfPresent([String].self, forKey: .commands) ?? []
        self.docsPath = try c.decodeIfPresent(String.self, forKey: .docsPath)
    }
}

struct CloudHostRecord: Decodable, Equatable, Identifiable {
    let id: String
    let label: String
    let provider: String
    let status: String
    let region: String?
    let repoUrl: String?
    let hostId: String?
    let idleTimeoutSec: Int?
    let provisioningMode: String?
    let instructions: String?
    let instructionSummary: String?
    let lastError: String?
    let createdAt: String?
    let updatedAt: String?

    init(
        id: String,
        label: String,
        provider: String,
        status: String,
        region: String? = nil,
        repoUrl: String? = nil,
        hostId: String? = nil,
        idleTimeoutSec: Int? = nil,
        provisioningMode: String? = nil,
        instructions: String? = nil,
        instructionSummary: String? = nil,
        lastError: String? = nil,
        createdAt: String? = nil,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.label = label
        self.provider = provider
        self.status = status
        self.region = region
        self.repoUrl = repoUrl
        self.hostId = hostId
        self.idleTimeoutSec = idleTimeoutSec
        self.provisioningMode = provisioningMode
        self.instructions = instructions
        self.instructionSummary = instructionSummary
        self.lastError = lastError
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, label, provider, status, region, repoUrl, hostId, relayHostId
        case idleTimeoutSec, provisioningMode, instructions, lastError, createdAt, updatedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        label = try c.decode(String.self, forKey: .label)
        provider = try c.decode(String.self, forKey: .provider)
        status = try c.decode(String.self, forKey: .status)
        region = try c.decodeIfPresent(String.self, forKey: .region)
        repoUrl = try c.decodeIfPresent(String.self, forKey: .repoUrl)
        hostId = try c.decodeIfPresent(String.self, forKey: .relayHostId)
            ?? c.decodeIfPresent(String.self, forKey: .hostId)
        idleTimeoutSec = try c.decodeIfPresent(Int.self, forKey: .idleTimeoutSec)
        let decodedInstructions = try c.decodeIfPresent(CloudHostInstructions.self, forKey: .instructions)
        provisioningMode = try c.decodeIfPresent(String.self, forKey: .provisioningMode) ?? decodedInstructions?.mode
        let cmd = decodedInstructions?.combinedCommand
        instructions = (cmd?.isEmpty == false) ? cmd : nil
        instructionSummary = decodedInstructions?.summary
        lastError = try c.decodeIfPresent(String.self, forKey: .lastError)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt)
    }

    var providerLabel: String {
        switch provider.lowercased() {
        case "cloudrun", "cloud": "Cloud computer"
        case "ssh_linux", "linux": "SSH Linux"
        case "ssh_mac", "mac": "SSH Mac"
        case "ssh_host": "SSH host"
        default: provider.isEmpty ? "Host" : provider
        }
    }

    var hostKind: HostKind {
        let lower = provider.lowercased()
        if lower.contains("cloud") { return .cloud }
        if lower.contains("linux") || lower == "ssh_host" { return .linux }
        return .mac
    }

    var statusLabel: String {
        switch status.lowercased() {
        case "running": "Running"
        case "sleeping": "Sleeping"
        case "stopped": "Stopped"
        case "provisioning": "Provisioning"
        case "error": "Error"
        default: status.isEmpty ? "Unknown" : status.capitalized
        }
    }

    var statusTone: StatusTone {
        switch status.lowercased() {
        case "running": .success
        case "provisioning": .accent
        case "error": .danger
        default: .neutral
        }
    }

    var isManualProvisioning: Bool {
        provisioningMode == "manual_docker" || provisioningMode == "manual_ssh"
    }

    var canWake: Bool {
        ["sleeping", "stopped", "error"].contains(status.lowercased())
    }

    var canSleep: Bool {
        status.lowercased() == "running"
    }

    func withProvisioning(mode: String?, instructions: CloudHostInstructions?) -> CloudHostRecord {
        let cmd = instructions?.combinedCommand
        return CloudHostRecord(
            id: id,
            label: label,
            provider: provider,
            status: status,
            region: region,
            repoUrl: repoUrl,
            hostId: hostId,
            idleTimeoutSec: idleTimeoutSec,
            provisioningMode: mode ?? instructions?.mode ?? provisioningMode,
            instructions: (cmd?.isEmpty == false) ? cmd : self.instructions,
            instructionSummary: instructions?.summary ?? self.instructionSummary,
            lastError: lastError,
            createdAt: createdAt,
            updatedAt: updatedAt
        )
    }
}

struct CloudHostsResponse: Decodable, Equatable {
    struct PairedHostSummary: Decodable, Equatable {
        let hostId: String
        let label: String?
        let connected: Bool?
        let deviceCount: Int?
    }

    let ok: Bool?
    let runnerConfigured: Bool
    let hosts: [CloudHostRecord]
    let pairedHosts: [PairedHostSummary]?

    init(
        ok: Bool? = true,
        runnerConfigured: Bool = false,
        hosts: [CloudHostRecord] = [],
        pairedHosts: [PairedHostSummary]? = nil
    ) {
        self.ok = ok
        self.runnerConfigured = runnerConfigured
        self.hosts = hosts
        self.pairedHosts = pairedHosts
    }

    private enum CodingKeys: String, CodingKey {
        case ok, runnerConfigured, hosts, pairedHosts
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok)
        runnerConfigured = try c.decodeIfPresent(Bool.self, forKey: .runnerConfigured) ?? false
        hosts = try c.decodeIfPresent([CloudHostRecord].self, forKey: .hosts) ?? []
        pairedHosts = try c.decodeIfPresent([PairedHostSummary].self, forKey: .pairedHosts)
    }
}

struct CloudHostMutationResponse: Decodable, Equatable {
    let ok: Bool?
    let runnerConfigured: Bool?
    let provisioningMode: String?
    let instructions: CloudHostInstructions?
    let host: CloudHostRecord
}

struct CreateCloudHostPayload: Encodable, Equatable {
    let label: String
    let provider: String
    let region: String?
    let repoUrl: String?
    let idleTimeoutSec: Int?
}

struct RemoteHandoff: Codable, Equatable, Identifiable {
    let id: String
    let sourceHostId: String
    let targetHostId: String
    let sourceSessionId: String?
    let harness: String
    let repoName: String?
    let gitBranch: String?
    let status: String
    let targetSessionId: String?
    let errorMessage: String?
    let createdAt: String?
    let updatedAt: String?

    init(
        id: String,
        sourceHostId: String,
        targetHostId: String,
        sourceSessionId: String? = nil,
        harness: String,
        repoName: String? = nil,
        gitBranch: String? = nil,
        status: String,
        targetSessionId: String? = nil,
        errorMessage: String? = nil,
        createdAt: String? = nil,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.sourceHostId = sourceHostId
        self.targetHostId = targetHostId
        self.sourceSessionId = sourceSessionId
        self.harness = harness
        self.repoName = repoName
        self.gitBranch = gitBranch
        self.status = status
        self.targetSessionId = targetSessionId
        self.errorMessage = errorMessage
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    var isInProgress: Bool {
        let lower = status.lowercased()
        return lower == "pending" || lower == "claimed"
    }

    var isRunning: Bool {
        status.lowercased() == "running"
    }

    var isActive: Bool {
        isInProgress || isRunning
    }

    var statusLabel: String {
        switch status.lowercased() {
        case "pending": "Pending"
        case "claimed": "Claimed"
        case "running": "Running"
        case "completed", "done", "succeeded": "Completed"
        case "failed", "error": "Failed"
        case "expired": "Expired"
        default: status.isEmpty ? "Unknown" : status.capitalized
        }
    }

    var statusTone: StatusTone {
        switch status.lowercased() {
        case "pending", "claimed": .accent
        case "running", "completed", "done", "succeeded": .success
        case "failed", "error": .danger
        default: .neutral
        }
    }
}

struct CreateHandoffPayload: Encodable, Equatable {
    let sourceHostId: String
    let targetHostId: String
    let sourceSessionId: String
    let harness: String
    let repoName: String?
    let gitBranch: String?
    let contextSummary: String?
    let resumePrompt: String?
}

struct RemoteHandoffsResponse: Decodable, Equatable {
    let ok: Bool?
    let handoffs: [RemoteHandoff]
}

struct RemoteHandoffMutationResponse: Decodable, Equatable {
    let ok: Bool?
    let handoff: RemoteHandoff
}

struct PendingPairingClaim {
    let offerId: String
    let claimSecret: String
    let binding: HostBinding
    let signing: P256.Signing.PrivateKey
    let agreement: Curve25519.KeyAgreement.PrivateKey
}

enum GatewayError: LocalizedError, Equatable {
    case invalidURL, invalidLink, invalidSignInCode, invalidCode, signInRequired, invalidResponse, unavailable, status(Int)

    var errorDescription: String? {
        switch self {
        case .invalidURL: "Enter an HTTPS gateway address without credentials, a path or a query."
        case .invalidLink: "Paste a sign-in link from this gateway or a valid session token."
        case .invalidSignInCode: "Enter the 4-digit code from your email."
        case .invalidCode: "Enter the one-time code shown on your Mac."
        case .signInRequired, .status(401): "Sign in to the gateway to continue."
        case .invalidResponse: "The gateway returned an unexpected response. Refresh to check the current status."
        case .unavailable: "This request is no longer available. Refresh it or respond in the agent."
        case .status(403): "Your account does not have access to this action."
        case .status(404): "The gateway could not find this account or item."
        case .status(409): "The workspace changed or the request expired or was already used. Refresh and try again."
        case .status(429): "The gateway reached a limit. Try again later."
        case .status(let code): "The gateway could not complete the request (HTTP \(code))."
        }
    }
}

func gatewayProblem(_ error: Error) -> String {
    if let error = error as? GatewayError { return error.localizedDescription }
    if let urlError = error as? URLError {
        if urlError.code == .timedOut {
            return "The gateway is taking longer than usual."
        }
        return "Couldn’t reach the gateway. Check the address and your connection."
    }
    if error is DecodingError { return GatewayError.invalidResponse.localizedDescription }
    return "Couldn’t complete the request. Unlock your device and check the gateway settings."
}

extension Data {
    var gatewayHex: String { map { String(format: "%02x", $0) }.joined() }

    init?(gatewayHex value: String, count: Int) {
        guard value.utf8.count == count * 2, value.allSatisfy(\.isHexDigit) else { return nil }
        self.init(capacity: count)
        var tail = value[...]
        while !tail.isEmpty {
            guard let byte = UInt8(tail.prefix(2), radix: 16) else { return nil }
            append(byte)
            tail = tail.dropFirst(2)
        }
    }
}

/// A gateway owns its own cookie and selected workspace. Never let URLSession
/// persist them, attach another session's cookies or forward a redirect.
final class RejectRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) { completionHandler(nil) }
}

@MainActor
final class GatewayClient {
    nonisolated static let defaultBaseURL = URL(string: "https://engram.ani.computer")!
    let baseURL: URL
    let store: KeychainStore
    private let http: URLSession
    private var session: GatewaySession?
    var workspaceID: Int? { session?.workspaceID }
    var workspaceName: String? { session?.workspaceName }
    var email: String? { session?.email }
    private var attentionPath = "/api/attention"
    private var requests: [AttentionRequest] = []
    private var fetchedRequests: [String: AttentionRequest] = [:]
    private var requestSeq: [String: UInt64] = [:]
    private var attentionSeq: UInt64 = 0

    init(baseURL: URL = GatewayClient.defaultBaseURL, store: KeychainStore = .init(),
         configuration: URLSessionConfiguration = .ephemeral) throws {
        self.baseURL = try Self.baseURL(baseURL.absoluteString)
        self.store = store
        self.session = try store.session(for: self.baseURL)
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.timeoutIntervalForRequest = 30
        self.http = URLSession(configuration: configuration, delegate: RejectRedirects(), delegateQueue: nil)
    }

    deinit { http.invalidateAndCancel() }

    nonisolated static func routingID(for code: String) -> Data {
        Data(SHA256.hash(data: Data("edith-route-v1:\(code)".utf8)))
    }

    nonisolated static func baseURL(_ input: String) throws -> URL {
        let address = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if address.isEmpty { return defaultBaseURL }
        return try checkedURL(address, socket: false)
    }

    private nonisolated static func checkedURL(_ address: String, socket: Bool) throws -> URL {
        guard var url = URLComponents(string: address), let host = url.host?.lowercased(), !host.isEmpty,
              let scheme = url.scheme?.lowercased(), url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, socket || url.path.isEmpty || url.path == "/",
              scheme == (socket ? "wss" : "https") ||
                (scheme == (socket ? "ws" : "http") && ["localhost", "127.0.0.1", "[::1]"].contains(host))
        else { throw GatewayError.invalidURL }
        url.host = host
        url.scheme = scheme
        if !socket { url.path = "" }
        guard let result = url.url else { throw GatewayError.invalidURL }
        return result
    }

    nonisolated static func normalizeSignInCode(_ raw: String) -> String? {
        let stripped = raw.filter { !$0.isWhitespace && $0 != "-" }
        guard stripped.count == 4, stripped.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
        return stripped
    }

    nonisolated static func parsePairingCode(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let components = URLComponents(string: trimmed),
           let scheme = components.scheme?.lowercased(),
           ["edith", "https", "http"].contains(scheme) {
            guard let code = components.queryItems?.first(where: { $0.name == "code" })?.value?
                .trimmingCharacters(in: .whitespacesAndNewlines),
                  !code.isEmpty, code.utf16.count <= 128 else { return nil }
            return code
        }
        guard trimmed.utf16.count <= 128 else { return nil }
        return trimmed
    }

    func requestSignInLink(email: String) async throws {
        struct Delivery: Decodable { let sent: Bool }
        let (data, _) = try await send("/api/login/email", method: "POST", body: ["email": email])
        guard try JSONDecoder().decode(Delivery.self, from: data).sent else { throw GatewayError.invalidResponse }
    }

    /// Optional AI-assisted message layout classification (Typesafe Jev when enabled for the org).
    /// Returns nil when signed out, offline, or the gateway cannot respond.
    func structureMessage(text: String, runtime: String? = nil) async -> MessagePresentation? {
        guard let session else { return nil }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 120, trimmed.count <= 8192 else { return nil }
        struct ResponsePayload: Decodable {
            let ok: Bool
            let presentation: MessagePresentation
        }
        var payload: [String: String] = ["text": trimmed]
        if let runtime, !runtime.isEmpty { payload["runtime"] = String(runtime.prefix(64)) }
        guard let (data, _) = try? await send("/api/remote/structure-message", method: "POST", body: payload, cookie: session.token),
              let decoded = try? JSONDecoder().decode(ResponsePayload.self, from: data),
              decoded.ok
        else { return nil }
        return decoded.presentation
    }

    func signIn(email: String, code: String) async throws {
        let cleanEmail = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !cleanEmail.isEmpty, cleanEmail.contains("@"),
              let cleanCode = Self.normalizeSignInCode(code) else {
            throw GatewayError.invalidSignInCode
        }
        let (data, response) = try await send("/api/login/code", method: "POST",
                                              body: ["email": cleanEmail, "code": cleanCode])
        let secret = try extractSessionCookie(from: response)
        try finishSignIn(secret: secret, data: data)
    }

    /// Only send the one-use fragment to its issuing gateway. The authenticated
    /// human session from this exchange also authorizes the console endpoints.
    func signIn(token: String) async throws {
        let value = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let secret: String
        let data: Data
        if Self.validSession(value) {
            secret = value
            (data, _) = try await send("/api/me", cookie: secret)
        } else {
            guard var url = URLComponents(string: value), url.host != nil, url.path == "/app",
                  let fragment = url.fragment, fragment.wholeMatch(of: #/join=inv_[A-Za-z0-9_-]{32}/#) != nil
            else { throw GatewayError.invalidLink }
            url.fragment = nil
            url.path = ""
            guard let origin = url.string, try Self.baseURL(origin) == baseURL else { throw GatewayError.invalidLink }
            let response: HTTPURLResponse
            (data, response) = try await send("/api/invites/accept", method: "POST",
                                              body: ["token": String(fragment.dropFirst(5))])
            secret = try extractSessionCookie(from: response)
        }
        try finishSignIn(secret: secret, data: data)
    }

    private func extractSessionCookie(from response: HTTPURLResponse) throws -> String {
        guard let header = response.value(forHTTPHeaderField: "Set-Cookie"),
              let sessionCookie = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: baseURL)
                .first(where: { $0.name == "engram_session" }),
              Self.validSession(sessionCookie.value) else { throw GatewayError.invalidResponse }
        return sessionCookie.value
    }

    private func finishSignIn(secret: String, data: Data) throws {
        struct Account: Decodable {
            struct Org: Decodable { let id: Int; let name: String }
            let email, role: String
            let org: Org
        }
        let actor = try JSONDecoder().decode(Account.self, from: data)
        guard ["owner", "member"].contains(actor.role), !actor.email.isEmpty, actor.org.id > 0 else {
            throw GatewayError.signInRequired
        }
        let next = GatewaySession(token: secret, email: actor.email, workspaceID: actor.org.id, workspaceName: actor.org.name)
        try store.setSession(next, for: baseURL)
        session = next
        requests = []
        fetchedRequests.removeAll()
        requestSeq.removeAll()
        attentionSeq &+= 1
    }

    private static func validSession(_ value: String) -> Bool {
        value.wholeMatch(of: #/ens_[A-Za-z0-9_-]{32}/#) != nil
    }

    func signOut() throws {
        try store.setSession(nil, for: baseURL)
        session = nil
        requests = []
        fetchedRequests.removeAll()
        requestSeq.removeAll()
        attentionSeq &+= 1
    }

    func bindings() throws -> [HostBinding] {
        guard let session else { return [] }
        return try store.bindings(for: baseURL, session: session)
    }

    private struct PairingCompletionPayload: Decodable {
        let device: RemoteDevice
        let hostEd25519PubHex, hostX25519PubHex: String
        let relayUrl, lanUrl: String?
    }

    private struct PairingClaimPayload: Decodable {
        let offerId, claimSecret: String
        let device: RemoteDevice
        let hostEd25519PubHex, hostX25519PubHex: String
        let relayUrl, lanUrl: String?
    }

    private func buildHostBinding(
        device: RemoteDevice,
        hostEd25519PubHex: String,
        hostX25519PubHex: String,
        relayUrl: String?,
        lanUrl: String?,
        routing: Data
    ) throws -> HostBinding {
        guard let id = Data(gatewayHex: device.id, count: 16), device.revokedAt == nil,
              device.displayProfile == "RichMobile", device.sigAlg == "EcdsaP256", !device.hostId.isEmpty,
              let capsMask = device.capsMask,
              let ed = Data(gatewayHex: hostEd25519PubHex, count: 32),
              let x = Data(gatewayHex: hostX25519PubHex, count: 32) else { throw GatewayError.invalidResponse }
        return HostBinding(
            deviceBytes: id, hostID: device.hostId, label: device.label, routingID: routing,
            hostEd25519: ed, hostX25519: x,
            relayURL: try relayUrl.map { try Self.checkedURL($0, socket: true) },
            lanURL: try lanUrl.map { try Self.checkedURL($0, socket: true) },
            capsMask: capsMask
        )
    }

    func claimPairing(code: String, label: String = "iPhone") async throws -> PendingPairingClaim {
        guard let code = Self.parsePairingCode(code) else { throw GatewayError.invalidCode }
        let routing = Self.routingID(for: code)
        let signing = P256.Signing.PrivateKey()
        let agreement = Curve25519.KeyAgreement.PrivateKey()
        let (data, _) = try await send("/api/remote/pairing/claim", method: "POST", body: [
            "pairingCode": code, "label": label, "kind": "ios", "displayProfile": "RichMobile",
            "sigAlg": "EcdsaP256", "routingId": routing.gatewayHex,
            "verifyKeyHex": signing.publicKey.x963Representation.gatewayHex,
            "x25519PubHex": agreement.publicKey.rawRepresentation.gatewayHex
        ])
        let response = try JSONDecoder().decode(PairingClaimPayload.self, from: data)
        guard !response.offerId.isEmpty, !response.claimSecret.isEmpty else { throw GatewayError.invalidResponse }
        let binding = try buildHostBinding(
            device: response.device,
            hostEd25519PubHex: response.hostEd25519PubHex,
            hostX25519PubHex: response.hostX25519PubHex,
            relayUrl: response.relayUrl,
            lanUrl: response.lanUrl,
            routing: routing
        )
        return PendingPairingClaim(
            offerId: response.offerId,
            claimSecret: response.claimSecret,
            binding: binding,
            signing: signing,
            agreement: agreement
        )
    }

    func exchangePairingSession(_ claim: PendingPairingClaim) async throws -> Bool {
        let (data, response) = try await send("/api/remote/pairing/exchange", method: "POST", body: [
            "offerId": claim.offerId,
            "claimSecret": claim.claimSecret
        ])
        if response.statusCode == 202 { return false }
        let secret = try extractSessionCookie(from: response)
        try finishSignIn(secret: secret, data: data)
        guard let session else { throw GatewayError.invalidResponse }
        var hosts = try bindings()
        guard !hosts.contains(where: { $0.id == claim.binding.id }) else { return true }
        hosts.append(claim.binding)
        try store.saveIdentity(signing: claim.signing, agreement: claim.agreement, for: claim.binding)
        do {
            try store.setBindings(hosts, for: baseURL, session: session)
        } catch {
            try? store.removeIdentity(for: claim.binding)
            throw error
        }
        return true
    }

    func pair(code: String, label: String = "iPhone") async throws -> HostBinding {
        guard let session else { throw GatewayError.signInRequired }
        guard let code = Self.parsePairingCode(code) else { throw GatewayError.invalidCode }
        let routing = Self.routingID(for: code)
        let signing = P256.Signing.PrivateKey()
        let agreement = Curve25519.KeyAgreement.PrivateKey()
        let response: PairingCompletionPayload = try await request("/api/remote/pairing/complete", method: "POST", body: [
            "pairingCode": code, "label": label, "kind": "ios", "displayProfile": "RichMobile",
            "sigAlg": "EcdsaP256", "routingId": routing.gatewayHex,
            "verifyKeyHex": signing.publicKey.x963Representation.gatewayHex,
            "x25519PubHex": agreement.publicKey.rawRepresentation.gatewayHex
        ])
        let binding = try buildHostBinding(
            device: response.device,
            hostEd25519PubHex: response.hostEd25519PubHex,
            hostX25519PubHex: response.hostX25519PubHex,
            relayUrl: response.relayUrl,
            lanUrl: response.lanUrl,
            routing: routing
        )
        var hosts = try bindings()
        guard !hosts.contains(where: { $0.id == binding.id }) else { throw GatewayError.invalidResponse }
        hosts.append(binding)
        try store.saveIdentity(signing: signing, agreement: agreement, for: binding)
        do {
            try store.setBindings(hosts, for: baseURL, session: session)
        } catch {
            try? store.removeIdentity(for: binding)
            throw error
        }
        return binding
    }

    func relayToken(for binding: HostBinding) async throws -> String {
        struct Token: Decodable { let token: String }
        guard try bindings().contains(where: { $0.matchesPinnedIdentity(binding) }) else { throw GatewayError.unavailable }
        let result: Token = try await request("/api/remote/relay-token", method: "POST", body: [
            "deviceId": binding.deviceID, "routingId": binding.routingID.gatewayHex, "role": "controller"
        ])
        guard !result.token.isEmpty, try bindings().contains(where: { $0.matchesPinnedIdentity(binding) }) else {
            throw GatewayError.unavailable
        }
        return result.token
    }

    /// Persists a new grant mirror for one pinned binding. Returns the updated
    /// binding, or nil when nothing changed or the binding is no longer stored.
    @discardableResult
    func updateCaps(_ mask: Int, for binding: HostBinding) throws -> HostBinding? {
        guard let session, DeviceCapabilities.isValidReported(mask) else { return nil }
        var hosts = try bindings()
        guard let index = hosts.firstIndex(where: { $0.matchesPinnedIdentity(binding) }) else { return nil }
        let updated = hosts[index].withCaps(mask)
        guard updated.capsMask != hosts[index].capsMask else { return nil }
        hosts[index] = updated
        try store.setBindings(hosts, for: baseURL, session: session)
        return updated
    }

    func devices() async throws -> [RemoteDevice] {
        struct Listing: Decodable { let devices: [RemoteDevice] }
        let result: Listing = try await request("/api/remote/devices")
        return result.devices
    }

    func revoke(deviceID: String) async throws -> Revocation {
        guard let session else { throw GatewayError.signInRequired }
        guard Data(gatewayHex: deviceID, count: 16) != nil else { throw GatewayError.invalidResponse }
        let result: Revocation = try await request("/api/remote/devices/\(deviceID)", method: "DELETE")
        guard result.ok else { throw GatewayError.invalidResponse }
        let current = try bindings()
        let remaining = current.filter { $0.deviceID != deviceID }
        try store.setBindings(remaining, for: baseURL, session: session)
        if let binding = current.first(where: { $0.deviceID == deviceID }) {
            try store.removeIdentity(for: binding)
        }
        return result
    }

    struct AttentionInbox: Equatable {
        let requests: [AttentionRequest]
        let moreRequests: Bool
        let moreReported: Bool
        var isPartial: Bool { moreRequests || moreReported }
    }

    func attention() async throws -> AttentionInbox {
        struct Inbox: Decodable {
            let requests: [AttentionRequest]
            let moreRequests: Bool?
            let moreReported: Bool?
        }
        attentionSeq &+= 1
        let gen = attentionSeq
        let inbox: Inbox
        do {
            inbox = try await request(attentionPath)
        } catch GatewayError.status(404) where attentionPath == "/api/attention" {
            // Older gateways mounted execution-attention.ts at /api/execution-attention.
            // Discover on GET only. Never replay a decision POST.
            attentionPath = "/api/execution-attention"
            inbox = try await request(attentionPath)
        }
        let result = AttentionInbox(
            requests: inbox.requests,
            moreRequests: inbox.moreRequests ?? false,
            moreReported: inbox.moreReported ?? false
        )
        let inboxIDs = Set(result.requests.map(\.id))
        let nextFetched = fetchedRequests.filter { key, _ in
            if inboxIDs.contains(key) { return true }
            if (requestSeq[key] ?? 0) > gen { return true }
            let truncatedForKind = key.hasPrefix("erp_") ? result.moreReported : result.moreRequests
            if truncatedForKind { return true }
            requestSeq[key] = gen
            return false
        }
        fetchedRequests = nextFetched
        var merged: [AttentionRequest] = []
        merged.reserveCapacity(result.requests.count)
        for req in result.requests {
            if let existingSeq = requestSeq[req.id], existingSeq > gen, let newer = fetchedRequests[req.id] {
                merged.append(newer)
            } else {
                merged.append(req)
                fetchedRequests[req.id] = req
                requestSeq[req.id] = gen
            }
        }
        for (id, req) in fetchedRequests where !inboxIDs.contains(id) {
            merged.append(req)
        }
        requests = merged
        return result
    }

    func attentionRequest(id: String) async throws -> AttentionRequest {
        struct Result: Decodable { let request: AttentionRequest }
        guard !id.isEmpty, id.range(of: #"^[A-Za-z0-9_-]+$"#, options: .regularExpression) != nil else {
            throw GatewayError.unavailable
        }
        attentionSeq &+= 1
        let gen = attentionSeq
        let result: Result
        do {
            result = try await request("\(attentionPath)/\(id)")
        } catch GatewayError.status(404) {
            if (requestSeq[id] ?? 0) <= gen {
                fetchedRequests.removeValue(forKey: id)
                requests.removeAll { $0.id == id }
                requestSeq[id] = gen
            }
            throw GatewayError.status(404)
        }
        if (requestSeq[result.request.id] ?? 0) <= gen {
            fetchedRequests[result.request.id] = result.request
            requestSeq[result.request.id] = gen
            if let index = requests.firstIndex(where: { $0.id == result.request.id }) {
                requests[index] = result.request
            } else {
                requests.append(result.request)
            }
        }
        return fetchedRequests[result.request.id] ?? result.request
    }

    func resolve(_ request: AttentionRequest, choice: String, optionID: String? = nil,
                 steeringNote: String? = nil) async throws -> AttentionRequest {
        struct Result: Decodable { let request: AttentionRequest }
        guard requests.contains(request) else { throw GatewayError.unavailable }
        let body = try request.decisionBody(choice: choice, optionID: optionID, steeringNote: steeringNote)
        // A timed-out decision has unknown delivery. Require a refresh before retrying.
        attentionSeq &+= 1
        requestSeq[request.id] = attentionSeq
        requests.removeAll { $0.id == request.id }
        fetchedRequests.removeValue(forKey: request.id)
        let result: Result = try await self.request("\(attentionPath)/\(request.id)/decision", method: "POST", body: body)
        let current = result.request
        guard current.id == request.id, current.operationDigest == request.operationDigest,
              current.decision == choice, current.decisionOptionId == optionID, current.status != "pending"
        else { throw GatewayError.invalidResponse }
        attentionSeq &+= 1
        requestSeq[current.id] = attentionSeq
        fetchedRequests[current.id] = current
        requests.append(current)
        return current
    }

    func registerAPNsDevice(token: String, environment: String, deviceLabel: String = "iPhone") async throws -> Bool {
        struct Registration: Decodable { let configured: Bool }
        let result: Registration = try await request("/api/attention/push/apns", method: "POST", body: [
            "deviceToken": token,
            "environment": environment,
            "deviceLabel": deviceLabel,
        ])
        return result.configured
    }

    func sendTestPush() async throws -> Int {
        struct Delivery: Decodable { let sent: Int }
        let result: Delivery = try await request("/api/attention/push/test", method: "POST", body: [:])
        return result.sent
    }

    // MARK: - Cloud & SSH Hosts

    private static func isValidHostID(_ id: String) -> Bool {
        !id.isEmpty && id.range(of: #"^[A-Za-z0-9_-]+$"#, options: .regularExpression) != nil
    }

    func cloudHosts() async throws -> CloudHostsResponse {
        try await request("/api/remote/hosts")
    }

    func createCloudHost(
        label: String,
        provider: String,
        region: String? = nil,
        repoUrl: String? = nil,
        idleTimeoutSec: Int? = nil
    ) async throws -> CloudHostMutationResponse {
        let cleanRegion = region?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanRepo = repoUrl?.trimmingCharacters(in: .whitespacesAndNewlines)
        let payload = CreateCloudHostPayload(
            label: label.trimmingCharacters(in: .whitespacesAndNewlines),
            provider: provider,
            region: (cleanRegion?.isEmpty == false) ? cleanRegion : nil,
            repoUrl: (cleanRepo?.isEmpty == false) ? cleanRepo : nil,
            idleTimeoutSec: idleTimeoutSec
        )
        return try await requestEncodable("/api/remote/hosts", method: "POST", body: payload)
    }

    func wakeCloudHost(id: String) async throws -> CloudHostMutationResponse {
        guard Self.isValidHostID(id) else { throw GatewayError.unavailable }
        return try await request("/api/remote/hosts/\(id)/wake", method: "POST", body: [:])
    }

    func sleepCloudHost(id: String) async throws -> CloudHostMutationResponse {
        guard Self.isValidHostID(id) else { throw GatewayError.unavailable }
        return try await request("/api/remote/hosts/\(id)/sleep", method: "POST", body: [:])
    }

    func terminateCloudHost(id: String) async throws -> Bool {
        struct Result: Decodable { let ok: Bool }
        guard Self.isValidHostID(id) else { throw GatewayError.unavailable }
        let result: Result = try await request("/api/remote/hosts/\(id)", method: "DELETE")
        guard result.ok else { throw GatewayError.invalidResponse }
        return true
    }

    // MARK: - Session Handoffs

    func listHandoffs() async throws -> [RemoteHandoff] {
        let response: RemoteHandoffsResponse = try await request("/api/remote/handoffs")
        return response.handoffs
    }

    func createHandoff(
        sourceHostId: String,
        targetHostId: String,
        sourceSessionId: String,
        harness: String,
        repoName: String? = nil,
        gitBranch: String? = nil,
        contextSummary: String? = nil,
        resumePrompt: String? = nil
    ) async throws -> RemoteHandoff {
        let cleaned = repoName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanRepo = (cleaned?.isEmpty == false) ? cleaned : nil
        let cleanBranch = gitBranch?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanSummary = contextSummary?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanPrompt = resumePrompt?.trimmingCharacters(in: .whitespacesAndNewlines)
        let payload = CreateHandoffPayload(
            sourceHostId: sourceHostId.trimmingCharacters(in: .whitespacesAndNewlines),
            targetHostId: targetHostId.trimmingCharacters(in: .whitespacesAndNewlines),
            sourceSessionId: sourceSessionId.trimmingCharacters(in: .whitespacesAndNewlines),
            harness: harness.trimmingCharacters(in: .whitespacesAndNewlines),
            repoName: cleanRepo,
            gitBranch: (cleanBranch?.isEmpty == false) ? cleanBranch : nil,
            contextSummary: (cleanSummary?.isEmpty == false) ? cleanSummary : nil,
            resumePrompt: (cleanPrompt?.isEmpty == false) ? cleanPrompt : nil
        )
        let response: RemoteHandoffMutationResponse = try await requestEncodable(
            "/api/remote/handoffs",
            method: "POST",
            body: payload
        )
        return response.handoff
    }

    private func request<T: Decodable>(_ path: String, method: String = "GET",
                                       body: [String: String]? = nil) async throws -> T {
        guard let session else { throw GatewayError.signInRequired }
        let bodyData = try body.map { try JSONEncoder().encode($0) }
        let (data, _) = try await send(path, method: method, bodyData: bodyData,
                                       cookie: session.token, workspaceID: session.workspaceID)
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func requestEncodable<T: Decodable, B: Encodable>(_ path: String, method: String, body: B) async throws -> T {
        guard let session else { throw GatewayError.signInRequired }
        let bodyData = try JSONEncoder().encode(body)
        let (data, _) = try await send(path, method: method, bodyData: bodyData,
                                       cookie: session.token, workspaceID: session.workspaceID)
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func send(_ path: String, method: String = "GET", body: [String: String]? = nil,
                      cookie: String? = nil, workspaceID: Int? = nil) async throws -> (Data, HTTPURLResponse) {
        let bodyData = try body.map { try JSONEncoder().encode($0) }
        return try await send(path, method: method, bodyData: bodyData, cookie: cookie, workspaceID: workspaceID)
    }

    private func send(_ path: String, method: String = "GET", bodyData: Data?,
                      cookie: String? = nil, workspaceID: Int? = nil) async throws -> (Data, HTTPURLResponse) {
        let original = session
        var request = URLRequest(url: baseURL.appending(path: path))
        request.httpMethod = method
        request.httpShouldHandleCookies = false
        request.setValue("1", forHTTPHeaderField: "X-Engram-Console")
        if let cookie { request.setValue("engram_session=\(cookie)", forHTTPHeaderField: "Cookie") }
        if let workspaceID { request.setValue(String(workspaceID), forHTTPHeaderField: "X-Engram-Workspace") }
        if let bodyData {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = bodyData
        }
        let (data, response) = try await http.data(for: request)
        try Task.checkCancellation()
        guard session == original else { throw CancellationError() }
        guard let response = response as? HTTPURLResponse else { throw GatewayError.invalidResponse }
        guard (200..<300).contains(response.statusCode) else { throw GatewayError.status(response.statusCode) }
        return (data, response)
    }
}
