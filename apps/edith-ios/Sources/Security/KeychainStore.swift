import CryptoKit
import Foundation
import Security

struct HostBinding: Codable, Identifiable, Equatable {
    let deviceBytes: Data
    var deviceID: String { deviceBytes.gatewayHex }
    var id: String { deviceID }
    let hostID: String
    let label: String
    let routingID: Data
    let hostEd25519: Data
    let hostX25519: Data
    let relayURL: URL?
    let lanURL: URL?
    /// Mutable grant mirror. Never part of the pinned identity; update it
    /// through `withCaps(_:)` so it stays masked to grantable bits.
    var capsMask: Int

    /// Same paired device, host keys and endpoints, ignoring `capsMask`.
    /// Use this (not `==`) wherever a stored binding authorizes a connection,
    /// so a live capability change never breaks token issuance.
    func matchesPinnedIdentity(_ other: HostBinding) -> Bool {
        deviceBytes == other.deviceBytes && hostID == other.hostID && label == other.label
            && routingID == other.routingID && hostEd25519 == other.hostEd25519
            && hostX25519 == other.hostX25519 && relayURL == other.relayURL && lanURL == other.lanURL
    }

    /// A copy with a new grant mirror, masked to remotely grantable bits.
    func withCaps(_ mask: Int) -> HostBinding {
        var copy = self
        copy.capsMask = DeviceCapabilities(mask: mask).rawValue
        return copy
    }
}

struct GatewaySession: Codable, Equatable {
    let token: String
    let email: String?
    let workspaceID: Int
    let workspaceName: String

    init(token: String, email: String? = nil, workspaceID: Int, workspaceName: String) {
        self.token = token
        self.email = email
        self.workspaceID = workspaceID
        self.workspaceName = workspaceName
    }
}

/// engramd rejects reuse of a controller's static key, even after revocation.
/// Generate one identity per pairing and never regenerate it on a read error.
struct KeychainStore {
    private let service: String

    init(service: String = "computer.ani.edith.ios") {
        self.service = service
    }

    private func identityAccount(_ binding: HostBinding) -> String {
        let scope = binding.hostX25519 + binding.routingID + binding.deviceBytes
        return "identity.v1." + Data(SHA256.hash(data: scope)).gatewayHex
    }

    func saveIdentity(signing: P256.Signing.PrivateKey, agreement: Curve25519.KeyAgreement.PrivateKey,
                      for binding: HostBinding) throws {
        // Keep the two 32-byte scalars together so a partial write can't split a pair.
        var secret = signing.rawRepresentation + agreement.rawRepresentation
        defer { secret.resetBytes(in: secret.indices) }
        try write(secret, for: identityAccount(binding), replacing: false)
    }

    func signingKey(for binding: HostBinding) throws -> P256.Signing.PrivateKey {
        guard var secret = try read(identityAccount(binding)) else { throw StoreError() }
        defer { secret.resetBytes(in: secret.indices) }
        guard secret.count == 64 else { throw StoreError() }
        return try P256.Signing.PrivateKey(rawRepresentation: secret.prefix(32))
    }

    func agreementKey(for binding: HostBinding) throws -> Curve25519.KeyAgreement.PrivateKey {
        guard var secret = try read(identityAccount(binding)) else { throw StoreError() }
        defer { secret.resetBytes(in: secret.indices) }
        guard secret.count == 64 else { throw StoreError() }
        return try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: secret.suffix(32))
    }

    func removeIdentity(for binding: HostBinding) throws {
        let status = SecItemDelete(query(identityAccount(binding)) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw StoreError() }
    }

    func session(for gateway: URL) throws -> GatewaySession? {
        guard let data = try read("session.\(gateway.absoluteString)") else { return nil }
        return try JSONDecoder().decode(GatewaySession.self, from: data)
    }

    func setSession(_ session: GatewaySession?, for gateway: URL) throws {
        let name = "session.\(gateway.absoluteString)"
        if let session {
            try write(JSONEncoder().encode(session), for: name)
        } else {
            let status = SecItemDelete(query(name) as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { throw StoreError() }
        }
    }

    // Keep a user's pinned hosts through session renewal, but never carry
    // them into a different gateway, user account, or selected workspace.
    private func bindingAccount(_ gateway: URL, _ session: GatewaySession) -> String {
        let scope = "\(gateway.absoluteString)\n\(session.workspaceID)\n\(session.email ?? "")"
        return "hosts." + Data(SHA256.hash(data: Data(scope.utf8))).gatewayHex
    }

    func bindings(for gateway: URL, session: GatewaySession) throws -> [HostBinding] {
        guard let data = try read(bindingAccount(gateway, session)) else { return [] }
        return try JSONDecoder().decode([HostBinding].self, from: data)
    }

    func setBindings(_ hosts: [HostBinding], for gateway: URL, session: GatewaySession) throws {
        try write(JSONEncoder().encode(hosts), for: bindingAccount(gateway, session))
    }

    private struct StoreError: LocalizedError {
        var errorDescription: String? { "Unable to access the Keychain. Unlock your device and try again." }
    }

    private func query(_ name: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: name
        ]
    }

    private func read(_ name: String) throws -> Data? {
        var attributes = query(name)
        attributes[kSecReturnData as String] = true
        attributes[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(attributes as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw StoreError() }
        return data
    }

    private func write(_ data: Data, for name: String, replacing: Bool = true) throws {
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        let key = query(name)
        var status = SecItemAdd(key.merging(attributes) { _, new in new } as CFDictionary, nil)
        if status == errSecDuplicateItem {
            guard replacing else { throw StoreError() }
            status = SecItemUpdate(key as CFDictionary, attributes as CFDictionary)
        }
        guard status == errSecSuccess else { throw StoreError() }
    }
}
