import Foundation

/// The host's catalog of agents and recent repositories, received on the
/// reserved `edith-host` channel only by RichMobile devices with VIEW|SPAWN.
/// Binary paths are never sent. Unknown keys are ignored; `v != 1` is ignored.
enum HostKind: String, Equatable, Sendable {
    case mac
    case linux
    case cloud

    var label: String {
        switch self {
        case .mac: "Mac"
        case .linux: "Linux"
        case .cloud: "Cloud"
        }
    }

    /// Vendored Lucide icon name bundled via `prepare-assets.sh`.
    var glyph: String {
        switch self {
        case .mac: "command"
        case .linux: "terminal"
        case .cloud: "cloud"
        }
    }
}

struct HostCatalog: Equatable, Sendable {
    struct Agent: Equatable, Identifiable, Sendable {
        let id: String
        let label: String
        let installed: Bool
        let wrapped: Bool
    }

    struct Repo: Equatable, Identifiable, Sendable {
        let id: String
        let name: String
        let path: String
        let lastActiveMs: Int64
    }

    let host: String
    let hostKind: HostKind?
    let hostOs: String?
    let hostArch: String?
    let uptimeSec: UInt64?
    let caps: Int?
    let features: [String]
    let maxRemoteSessions: Int?
    let agents: [Agent]
    let repos: [Repo]

    init(
        host: String,
        hostKind: HostKind? = nil,
        hostOs: String? = nil,
        hostArch: String? = nil,
        uptimeSec: UInt64? = nil,
        caps: Int?,
        features: [String],
        maxRemoteSessions: Int?,
        agents: [Agent],
        repos: [Repo]
    ) {
        self.host = host
        self.hostKind = hostKind
        self.hostOs = hostOs
        self.hostArch = hostArch
        self.uptimeSec = uptimeSec
        self.caps = caps
        self.features = features
        self.maxRemoteSessions = maxRemoteSessions
        self.agents = agents
        self.repos = repos
    }

    var hostKindLabel: String? { hostKind?.label }

    /// Clean computer name with `.lan` / `.local` network suffixes stripped.
    var displayName: String? {
        let cleaned = Self.friendlyHostName(host)
        return cleaned.isEmpty ? nil : cleaned
    }

    var formattedUptime: String? { Self.formatUptime(uptimeSec) }

    /// Plain-English host status without raw CPU architecture labels (`aarch64`, `x86_64`).
    var metadataCaption: String? {
        if let uptime = formattedUptime, !uptime.isEmpty {
            return "Active \(uptime)"
        }
        if hostKind != nil || hostOs != nil {
            return "Online"
        }
        return nil
    }

    /// Strips trailing `.lan` / `.local` network suffixes and surrounding whitespace.
    static func friendlyHostName(_ raw: String) -> String {
        var cleaned = TerminalSanitizer.clean(raw).trimmingCharacters(in: .whitespacesAndNewlines)
        while cleaned.hasSuffix(".") {
            cleaned.removeLast()
        }
        let lower = cleaned.lowercased()
        if lower.hasSuffix(".local"), cleaned.count > 6 {
            cleaned = String(cleaned.dropLast(6))
        } else if lower.hasSuffix(".lan"), cleaned.count > 4 {
            cleaned = String(cleaned.dropLast(4))
        }
        return cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func formatUptime(_ seconds: UInt64?) -> String? {
        guard let seconds else { return nil }
        if seconds < 60 { return "\(seconds)s" }
        if seconds < 3_600 { return "\(seconds / 60)m" }
        if seconds < 86_400 { return "\(seconds / 3_600)h" }
        let days = seconds / 86_400
        let hours = (seconds % 86_400) / 3_600
        return hours > 0 ? "\(days)d \(hours)h" : "\(days)d"
    }

    var installedAgents: [Agent] { agents.filter(\.installed) }

    /// `/Users/<name>` or `/home/<name>` inferred from recent repositories, used
    /// only to expand a `~/` custom path. The Mac re-checks containment.
    var inferredHome: String? {
        for repo in repos {
            let parts = repo.path.split(separator: "/", omittingEmptySubsequences: true)
            if parts.count >= 2, parts[0] == "Users" || parts[0] == "home" {
                return "/\(parts[0])/\(parts[1])"
            }
        }
        return nil
    }

    static let maxAgents = 32
    static let maxRepos = 50

    static func decode(_ data: Data) -> HostCatalog? {
        guard data.count <= 64 * 1024,
              let object = (try? JSONSerialization.jsonObject(with: data)) as? WireObject,
              (object["v"] as? NSNumber)?.intValue == 1, !isBool(object["v"]) else { return nil }
        let hostKind = (object["hostKind"] as? String).flatMap { HostKind(rawValue: $0) }
        let hostOs = cleanNonEmpty(object["hostOs"] as? String, limit: 32)
        let hostArch = cleanNonEmpty(object["hostArch"] as? String, limit: 32)
        let uptimeSec = (object["uptimeSec"] as? NSNumber).flatMap { isBool($0) ? nil : UInt64(exactly: $0) }
        let caps = (object["caps"] as? NSNumber).flatMap { isBool($0) ? nil : Int(exactly: $0) }
        let features = ((object["features"] as? [Any]) ?? []).compactMap { $0 as? String }.prefix(32)
        let limits = object["limits"] as? WireObject
        let maxRemote = (limits?["maxRemoteSessions"] as? NSNumber).flatMap { Int(exactly: $0) }

        var seenAgents = Set<String>()
        let agents: [Agent] = ((object["agents"] as? [Any]) ?? []).prefix(maxAgents).compactMap { raw in
            guard let item = raw as? WireObject, let id = item["id"] as? String, validAgentID(id),
                  seenAgents.insert(id).inserted else { return nil }
            let label = clean(item["label"] as? String, limit: 160) ?? id
            return Agent(id: id, label: label.isEmpty ? id : label,
                         installed: item["installed"] as? Bool ?? false,
                         wrapped: item["wrapped"] as? Bool ?? false)
        }

        var seenRepos = Set<String>()
        let repos: [Repo] = ((object["repos"] as? [Any]) ?? []).prefix(maxRepos).compactMap { raw in
            guard let item = raw as? WireObject, let id = item["id"] as? String,
                  id.utf8.count == 16, id.allSatisfy(\.isHexDigit),
                  let path = item["path"] as? String, path.hasPrefix("/"), path.utf8.count <= 1024,
                  !path.unicodeScalars.contains(where: TerminalSanitizer.isUnsafe),
                  seenRepos.insert(id).inserted else { return nil }
            let fallback = URL(fileURLWithPath: path).lastPathComponent
            let name = clean(item["name"] as? String, limit: 160).flatMap { $0.isEmpty ? nil : $0 } ?? fallback
            let last = (item["lastActiveMs"] as? NSNumber).flatMap { Int64(exactly: $0) } ?? 0
            return Repo(id: id, name: name, path: path, lastActiveMs: last)
        }

        return HostCatalog(
            host: clean(object["host"] as? String, limit: 160) ?? "",
            hostKind: hostKind,
            hostOs: hostOs,
            hostArch: hostArch,
            uptimeSec: uptimeSec,
            caps: caps, features: Array(features), maxRemoteSessions: maxRemote,
            agents: agents, repos: repos
        )
    }

    private static func validAgentID(_ id: String) -> Bool {
        (1...32).contains(id.utf8.count)
            && id.unicodeScalars.allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "-" || $0 == "_" }
    }

    private static func clean(_ text: String?, limit: Int) -> String? {
        guard let text else { return nil }
        let cleaned = TerminalSanitizer.clean(text).trimmingCharacters(in: .whitespacesAndNewlines)
        return String(cleaned.prefix(limit))
    }

    private static func cleanNonEmpty(_ text: String?, limit: Int) -> String? {
        guard let cleaned = clean(text, limit: limit), !cleaned.isEmpty else { return nil }
        return cleaned
    }

    private static func isBool(_ value: Any?) -> Bool {
        guard let number = value as? NSNumber else { return false }
        return CFGetTypeID(number) == CFBooleanGetTypeID()
    }
}

extension HostBinding {
    /// Human-friendly computer name with `.lan` / `.local` network suffixes stripped.
    var friendlyDisplayName: String {
        let cleaned = HostCatalog.friendlyHostName(hostID)
        return cleaned.isEmpty ? hostID : cleaned
    }

    /// Prefers the live host catalog's cleaned display name when available and clean,
    /// falling back to `friendlyDisplayName`.
    func friendlyDisplayName(catalog: HostCatalog?) -> String {
        if let catalogName = catalog?.displayName,
           !catalogName.isEmpty,
           !catalogName.contains("\u{FFFD}") {
            return catalogName
        }
        return friendlyDisplayName
    }
}
