import Foundation

/// The host's catalog of agents and recent repositories, received on the
/// reserved `edith-host` channel only by RichMobile devices with VIEW|SPAWN.
/// Binary paths are never sent. Unknown keys are ignored; `v != 1` is ignored.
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
    let caps: Int?
    let features: [String]
    let maxRemoteSessions: Int?
    let agents: [Agent]
    let repos: [Repo]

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

    private static func isBool(_ value: Any?) -> Bool {
        guard let number = value as? NSNumber else { return false }
        return CFGetTypeID(number) == CFBooleanGetTypeID()
    }
}
