import Foundation

/// Grants the Mac gives this paired device. Only the host enforces them. The
/// phone mirrors them so it can hide controls the Mac would refuse anyway.
/// `ADMIN` (32) can never be granted remotely, so it is never represented here.
struct DeviceCapabilities: OptionSet, Hashable, Sendable {
    let rawValue: Int

    init(rawValue: Int) { self.rawValue = rawValue & Self.remoteGrantable.rawValue }

    /// Masks unknown and administrative bits away.
    init(mask: Int) { self.init(rawValue: mask) }

    static let view = DeviceCapabilities(uncheckedBits: 1)
    static let decide = DeviceCapabilities(uncheckedBits: 2)
    static let steer = DeviceCapabilities(uncheckedBits: 4)
    static let ptyWrite = DeviceCapabilities(uncheckedBits: 8)
    static let spawn = DeviceCapabilities(uncheckedBits: 16)

    /// `VIEW | DECIDE | STEER | PTY_WRITE | SPAWN` = 31.
    static let remoteGrantable = DeviceCapabilities(uncheckedBits: 31)

    /// `Interrupt` on a live terminal needs both STEER and PTY_WRITE on the host.
    static let interruptTerminal: DeviceCapabilities = [.steer, .ptyWrite]

    private init(uncheckedBits: Int) { rawValue = uncheckedBits }

    /// A mask the host may legitimately report: within 1...31 and including VIEW.
    static func isValidReported(_ mask: Int) -> Bool {
        (1...31).contains(mask) && mask & 1 == 1
    }
}

extension HostBinding {
    var caps: DeviceCapabilities { DeviceCapabilities(mask: capsMask) }
}
