import Foundation

/// Fixed failure codes from `\u{1e}edith-spawn-result:`, plus local outcomes.
enum SpawnFailure: String, Equatable, Sendable {
    case rateLimited = "rate_limited"
    case agentUnavailable = "agent_unavailable"
    case repoNotAllowed = "repo_not_allowed"
    case limitReached = "limit_reached"
    case spawnFailed = "spawn_failed"
    case notPermitted = "not_permitted"
    /// Local: the request could not be delivered (never retried automatically).
    case undelivered
    /// Local: an unknown code from a newer host.
    case unknown

    var message: String {
        switch self {
        case .rateLimited: "Your Mac is limiting new sessions. Wait about 20 seconds, then try again."
        case .agentUnavailable: "That agent isn’t installed or trusted on your Mac. Choose another agent."
        case .repoNotAllowed: "Your Mac didn’t allow that folder. Choose a Git repository under your home folder."
        case .limitReached: "Your Mac has reached its live session limit. End a session, then try again."
        case .spawnFailed: "Your Mac couldn’t start the session. Check the agent on your Mac."
        case .notPermitted: "This iPhone can’t start sessions. Enable Start sessions for it in the Edith menu bar."
        case .undelivered: "Couldn’t reach your Mac. Check the Sessions list before trying again."
        case .unknown: "Your Mac didn’t start the session. Check the Edith menu bar on your Mac."
        }
    }
}

struct SpawnResult: Equatable, Sendable {
    let commandID: String
    let ok: Bool
    let sessionID: String?
    let failure: SpawnFailure?

    static func decode(_ data: Data) -> SpawnResult? {
        guard data.count <= 4096,
              let object = (try? JSONSerialization.jsonObject(with: data)) as? WireObject,
              let command = (object["commandId"] as? String)?.lowercased(),
              command.utf8.count == 32, command.allSatisfy(\.isHexDigit),
              let ok = object["ok"] as? Bool else { return nil }
        if ok {
            guard let session = object["sessionId"] as? String, (1...96).contains(session.utf8.count),
                  session.unicodeScalars.allSatisfy({ $0.isASCII && !TerminalSanitizer.isUnsafe($0) }),
                  session != HostEvents.sessionID else { return nil }
            return SpawnResult(commandID: command, ok: true, sessionID: session, failure: nil)
        }
        let code = object["error"] as? String
        return SpawnResult(commandID: command, ok: false, sessionID: nil,
                           failure: code.flatMap(SpawnFailure.init(rawValue:)) ?? .unknown)
    }
}

/// One `ControlCmd::Spawn` on the reserved `edith-host` channel. argv is
/// exactly the agent id; the initial prompt is never part of the command.
struct SpawnOperation: Equatable, Sendable {
    let agentID: String
    let cwd: String
    /// Catalog repo id, or nil for a custom path.
    let repoID: String?
    let commandID: [UInt8]

    init(agentID: String, cwd: String, repoID: String?, commandID: [UInt8] = SessionEnvelope.randomID()) {
        self.agentID = agentID
        self.cwd = cwd
        self.repoID = repoID
        self.commandID = commandID
    }

    var commandHex: String { Data(commandID).gatewayHex }

    var wireBody: WireObject {
        let operation: WireObject = [
            "harness": agentID,
            "tool_name": "Spawn",
            "argv": [agentID],
            "cwd": cwd,
            "repo": repoID.map { $0 as Any } ?? NSNull(),
            "target_path": NSNull(),
            "content_sha256": NSNull(),
            "env_delta": [Any]()
        ]
        return ["Control": ["Spawn": ["command_id": commandID, "operation": operation] as WireObject]]
    }
}

enum CustomPathIssue: Error, Equatable {
    case empty, notAbsolute, unknownHome, traversal, invalidCharacters, tooLong, outsideHome

    var message: String {
        switch self {
        case .empty: "Enter a folder path."
        case .notAbsolute: "Start the path with / or ~/."
        case .unknownHome: "Enter the full path, starting with /Users/."
        case .traversal: "Remove . and .. from the path."
        case .invalidCharacters: "The path contains characters your Mac won’t accept."
        case .tooLong: "The path is too long."
        case .outsideHome: "Choose a folder under your home folder."
        }
    }
}

enum CustomPath {
    /// Client-side checks only. The Mac canonicalizes, requires a Git work tree
    /// under `$HOME`, and applies its denylist before launching anything.
    static func validate(_ raw: String, home: String?) -> Result<String, CustomPathIssue> {
        var path = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty else { return .failure(.empty) }
        guard !path.unicodeScalars.contains(where: TerminalSanitizer.isUnsafe) else {
            return .failure(.invalidCharacters)
        }
        if path == "~" || path.hasPrefix("~/") {
            guard let home else { return .failure(.unknownHome) }
            path = home + path.dropFirst()
        }
        guard path.hasPrefix("/") else { return .failure(.notAbsolute) }
        let components = path.split(separator: "/", omittingEmptySubsequences: true)
        guard !components.contains(where: { $0 == "." || $0 == ".." }) else { return .failure(.traversal) }
        let normalized = "/" + components.joined(separator: "/")
        guard normalized.utf8.count <= 1024 else { return .failure(.tooLong) }
        if let home {
            let homeParts = home.split(separator: "/", omittingEmptySubsequences: true)
            guard components.count > homeParts.count, Array(components.prefix(homeParts.count)) == homeParts else {
                return .failure(.outsideHome)
            }
        }
        return .success(normalized)
    }
}
