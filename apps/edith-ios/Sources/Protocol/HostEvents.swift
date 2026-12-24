import Foundation

/// Records on the reserved `edith-host` pseudo-session. It is never a session:
/// it is intercepted before `LiveSession` creation, so no phantom card appears.
enum HostEvent: Equatable, Sendable {
    case catalog(HostCatalog)
    case spawnResult(SpawnResult)
    /// Acks, heartbeats, malformed or unknown records: consumed silently.
    case ignored
}

enum HostEvents {
    static let sessionID = "edith-host"
    static let catalogPrefix = "\u{1e}edith-host-catalog:"
    static let spawnResultPrefix = "\u{1e}edith-spawn-result:"

    static func parse(_ body: Any) -> HostEvent {
        guard let object = body as? WireObject, let event = object["Event"] as? WireObject,
              let output = event["Output"] as? WireObject, let text = output["Text"] as? String else {
            return .ignored
        }
        if text.hasPrefix(catalogPrefix) {
            return HostCatalog.decode(Data(text.dropFirst(catalogPrefix.count).utf8)).map(HostEvent.catalog) ?? .ignored
        }
        if text.hasPrefix(spawnResultPrefix) {
            return SpawnResult.decode(Data(text.dropFirst(spawnResultPrefix.count).utf8)).map(HostEvent.spawnResult) ?? .ignored
        }
        return .ignored
    }
}
