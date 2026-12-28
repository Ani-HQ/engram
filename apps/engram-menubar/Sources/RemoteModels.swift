import Foundation

enum RemoteCapabilities {
    static let view: UInt16 = 1
    static let decide: UInt16 = 2
    static let steer: UInt16 = 4
    static let ptyWrite: UInt16 = 8
    static let spawn: UInt16 = 16
    static let baseline = view | decide | steer
    static let remoteGrantable = baseline | ptyWrite | spawn

    static func mask(base: UInt16 = baseline, terminalKeyboard: Bool, startSessions: Bool) -> UInt16 {
        // A paired device may have fewer than the default three grants.
        (base & baseline) | (terminalKeyboard ? ptyWrite : 0) | (startSessions ? spawn : 0)
    }

    static func mask(fromCapNames names: [String]) -> UInt16 {
        names.reduce(into: UInt16(0)) { mask, name in
            switch name {
            case "VIEW": mask |= view
            case "DECIDE": mask |= decide
            case "STEER": mask |= steer
            case "PTY_WRITE": mask |= ptyWrite
            case "SPAWN": mask |= spawn
            default: break
            }
        }
    }

    static func friendlyErrorMessage(for code: String) -> String {
        switch code {
        case "invalid_device_id": "Invalid device ID. Refresh the device list."
        case "invalid_caps_mask": "The selected permissions are invalid."
        case "unsupported_caps": "This version of Edith doesn’t support those permissions."
        case "view_required": "The device needs permission to view sessions."
        case "profile_disallows_caps": "This device profile doesn’t support those permissions."
        case "unknown_device": "This device is no longer paired with this Mac."
        case "trust_store_unavailable": "Edith couldn’t access paired devices. Try again."
        case "invalid_action": "This version of Edith doesn’t support that auto-wrap action."
        case "unknown_agent": "Edith doesn’t recognize this CLI agent."
        case "unsafe_directory": "Check the ownership and permissions of ~/.edith and ~/.edith/bin, then retry."
        default: code
        }
    }
}

struct ActiveRemoteOffer: Decodable, Equatable {
    let offerId: String
    let pairingCode: String
    let relayUrl: String
    let hostId: String
    let expiresAt: String
}

struct PendingRemoteDevice: Decodable, Equatable {
    let id: String
    let label: String
    var kind: String?
    var sigAlg: String?
    var hostId: String?
    var displayProfile: String?
    var capsMask: UInt16?

    var isEpaper: Bool { displayProfile == "Epaper296x128" }
}

struct PairedRemoteDevice: Decodable, Identifiable, Equatable {
    let id: String
    let label: String
    var connected = false
    var hasRoute = false
    var relayUrl = ""
    var capsMask: UInt16?
    var caps: [String]?
    var displayProfile: String?
    var capsRevision: UInt64?
    var capsSyncPending: Bool?

    var isEpaper: Bool { displayProfile == "Epaper296x128" }

    var resolvedCapsMask: UInt16? {
        // A legacy status without grants cannot establish even the baseline.
        guard let mask = capsMask ?? caps.map(RemoteCapabilities.mask(fromCapNames:)),
              mask & RemoteCapabilities.view != 0 else { return nil }
        return mask & RemoteCapabilities.remoteGrantable
    }
}

struct RemoteConfirmResponse: Decodable, Equatable {
    let ok: Bool
    let deviceId: String?
    let label: String?
    let capsMask: UInt16?
    let gatewayApproved: Bool?
    let mirrored: Bool?

    var syncNotice: String? {
        if gatewayApproved == false { return "Paired on this Mac. Finishing account sync…" }
        if mirrored == false { return "Paired on this Mac. Permission sync is pending." }
        return nil
    }
}

struct RemoteCapsUpdateResponse: Decodable, Equatable {
    let ok: Bool
    let deviceId: String
    let capsMask: UInt16
    let previousCapsMask: UInt16?
    let caps: [String]?
    let capsRevision: UInt64?
    let mirrored: Bool?
}

struct RemoteWrapAgentStatus: Decodable, Equatable {
    let id: String
    let installed: Bool
    let modified: Bool
    let realBinary: Bool
}

struct RemoteWrapStatus: Decodable, Equatable {
    let ok: Bool?
    let error: String?
    let dir: String?
    let agents: [RemoteWrapAgentStatus]?
    let shellRc: Bool?
    let onPath: Bool?

    // Alternate status shape used by daemons reporting aggregate wrap settings.
    let enabled: Bool?
    let shimDirectory: String?
    let shimDirectoryReady: Bool?
    let wrappedAgents: [String]?
    let shellRCPath: String?
    let pathConfigured: Bool?

    var isEnabled: Bool {
        agents?.contains(where: \.installed) ?? enabled ?? false
    }

    var displayAgents: [String] {
        let ids = agents?.filter(\.installed).map(\.id) ?? wrappedAgents ?? []
        return ids.map(Self.friendlyAgentLabel(for:))
    }

    var hasAvailableAgents: Bool {
        agents?.contains(where: \.realBinary) ?? (wrappedAgents?.isEmpty == false)
    }

    var shimDirectoryDisplay: String { dir ?? shimDirectory ?? "~/.edith/bin" }
    var shellRcConfigured: Bool { shellRc ?? pathConfigured ?? false }

    // The daemon's current PATH can predate a successful shell startup file edit.
    var pathActiveInCurrentEnv: Bool? { onPath }

    var modifiedAgentIds: [String] {
        agents?.filter(\.modified).map(\.id) ?? []
    }

    var isPartiallyConfigured: Bool {
        if !modifiedAgentIds.isEmpty { return true }
        if !isEnabled { return shellRcConfigured }
        return !shellRcConfigured || shimDirectoryReady == false || displayAgents.isEmpty
            || agents?.contains(where: { $0.installed != $0.realBinary }) == true
    }

    static func friendlyAgentLabel(for id: String) -> String {
        switch id {
        case "claude": "Claude Code"
        case "codex": "Codex"
        case "gemini": "Gemini CLI"
        case "agy", "antigravity": "Antigravity"
        case "cursor-agent": "Cursor Agent"
        case "opencode": "OpenCode"
        case "aider": "Aider"
        default: id
        }
    }
}

struct RemoteStatusResponse: Decodable, Equatable {
    let relayUrl: String
    let hasCredentials: Bool
    let hostEd25519PubHex: String?
    let hostX25519PubHex: String?
    var activeOffer: ActiveRemoteOffer?
    var pendingDevice: PendingRemoteDevice?
    var devices: [PairedRemoteDevice]
    let error: String?
    let wrap: RemoteWrapStatus?
    let supportsDeviceCaps: Bool?

    // The locked status format can omit the flag. A pending offer comes from
    // the gateway, so only existing host records can help detect an old daemon.
    var canChoosePairPermissions: Bool {
        supportsDeviceCaps ?? (devices.isEmpty || devices.contains { $0.resolvedCapsMask != nil })
    }
}
