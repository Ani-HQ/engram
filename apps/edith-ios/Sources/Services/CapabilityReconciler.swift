import Foundation

/// Where a grant observation came from. The Mac is authoritative: a report on
/// the live encrypted channel wins over the gateway's display mirror.
enum CapabilitySource: Equatable {
    case host
    case gateway
}

enum CapabilityReconciler {
    /// The gateway's mirrored mask for a pinned binding, if the listing has a
    /// live (unrevoked) device with the same id and host.
    static func gatewayMask(for binding: HostBinding, in devices: [RemoteDevice]) -> Int? {
        guard let device = devices.first(where: {
            $0.id.lowercased() == binding.deviceID && $0.hostId == binding.hostID && $0.revokedAt == nil
        }), let mask = device.capsMask, DeviceCapabilities.isValidReported(mask) else { return nil }
        return mask
    }

    /// A gateway mirror never overrides what the host reported on this
    /// connection; it fills in when the host has not reported anything.
    static func shouldApply(_ source: CapabilitySource, hostReportedOnActiveConnection: Bool) -> Bool {
        source == .host || !hostReportedOnActiveConnection
    }

    /// Replaces the binding with the same pinned identity, keeping order.
    static func replacing(_ updated: HostBinding, in hosts: [HostBinding]) -> [HostBinding] {
        hosts.map { $0.matchesPinnedIdentity(updated) ? updated : $0 }
    }

    /// Gateway listing → bindings whose mirrored mask differs.
    static func changes(for hosts: [HostBinding], devices: [RemoteDevice]) -> [HostBinding] {
        hosts.compactMap { host in
            guard let mask = gatewayMask(for: host, in: devices), mask != host.capsMask else { return nil }
            return host.withCaps(mask)
        }
    }
}
