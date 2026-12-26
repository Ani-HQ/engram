import XCTest
@testable import Edith

@MainActor
final class CapabilityTests: XCTestCase {
    static func binding(caps: Int = 7, routing: UInt8 = 1) -> HostBinding {
        HostBinding(deviceBytes: Data(repeating: 0xab, count: 16), hostID: "Test Mac", label: "iPhone",
                    routingID: Data(repeating: routing, count: 32), hostEd25519: Data(repeating: 2, count: 32),
                    hostX25519: Data(repeating: 3, count: 32), relayURL: URL(string: "wss://relay.invalid/ws"),
                    lanURL: nil, capsMask: caps)
    }

    static func ptySession(id: String = "a1", readOnly: Bool = false) throws -> LiveSession {
        var session = LiveSession(id: id, epoch: 9)
        _ = try session.apply(SessionEnvelope(id: id, epoch: 9, sequence: 1,
                                              body: ["Event": ["Status": ["tier": "LivePty", "status": "Running"]]]))
        if readOnly {
            _ = try session.apply(SessionEnvelope(id: id, epoch: 9, sequence: 2, body: ["Event": ["Output": [
                "Text": "\u{1e}edith-session:{\"label\":\"claude\",\"readOnly\":true}"
            ]]]))
        }
        return session
    }

    private func descriptor(_ id: String, seq: UInt64, caps: Int, readOnly: Bool) -> SessionEnvelope {
        SessionEnvelope(id: id, epoch: 9, sequence: seq, body: ["Event": ["Output": [
            "Text": "\u{1e}edith-session:{\"label\":\"claude\",\"readOnly\":\(readOnly),\"caps\":\(caps)}"
        ]]])
    }

    private func catalogEnvelope(caps: Int, seq: UInt64 = 1) -> SessionEnvelope {
        let json = "{\"v\":1,\"host\":\"Studio\",\"caps\":\(caps),\"features\":[\"terminal_ext_v1\"],"
            + "\"limits\":{\"maxRemoteSessions\":8},\"agents\":[{\"id\":\"claude\",\"label\":\"Claude Code\","
            + "\"installed\":true,\"wrapped\":false}],\"repos\":[]}"
        return SessionEnvelope(id: HostEvents.sessionID, epoch: 1, sequence: seq,
                               body: ["Event": ["Output": ["Text": HostEvents.catalogPrefix + json]]])
    }

    func testCapabilityMaskNeverRepresentsAdmin() {
        XCTAssertEqual(DeviceCapabilities(mask: 63).rawValue, 31)
        XCTAssertEqual(DeviceCapabilities(mask: 32).rawValue, 0)
        XCTAssertEqual(DeviceCapabilities.remoteGrantable.rawValue, 31)
        XCTAssertEqual([DeviceCapabilities.view, .decide, .steer, .ptyWrite, .spawn].map(\.rawValue), [1, 2, 4, 8, 16])
        XCTAssertEqual(DeviceCapabilities.interruptTerminal.rawValue, 12)
        XCTAssertTrue(DeviceCapabilities.isValidReported(1))
        XCTAssertTrue(DeviceCapabilities.isValidReported(31))
        XCTAssertFalse(DeviceCapabilities.isValidReported(0))
        XCTAssertFalse(DeviceCapabilities.isValidReported(30), "VIEW is required")
        XCTAssertFalse(DeviceCapabilities.isValidReported(33), "ADMIN is never remote")
        XCTAssertEqual(Self.binding(caps: 63).withCaps(63).capsMask, 31)
    }

    func testPinnedIdentityIgnoresCapsButNothingElse() {
        let original = Self.binding(caps: 7)
        let upgraded = original.withCaps(31)
        XCTAssertNotEqual(original, upgraded, "== includes caps; that is the trap")
        XCTAssertTrue(original.matchesPinnedIdentity(upgraded))
        XCTAssertFalse(original.matchesPinnedIdentity(Self.binding(caps: 7, routing: 9)))
        let otherRelay = HostBinding(deviceBytes: original.deviceBytes, hostID: original.hostID, label: original.label,
                                     routingID: original.routingID, hostEd25519: original.hostEd25519,
                                     hostX25519: original.hostX25519, relayURL: URL(string: "wss://evil.invalid/ws"),
                                     lanURL: nil, capsMask: 7)
        XCTAssertFalse(original.matchesPinnedIdentity(otherRelay))
    }

    func testGatewayReconciliationAndConflictPolicy() {
        let host = Self.binding(caps: 7)
        func device(_ id: String, caps: Int, revoked: String? = nil, hostId: String = "Test Mac") -> RemoteDevice {
            RemoteDevice(id: id, label: "iPhone", kind: "ios", displayProfile: "RichMobile", sigAlg: "EcdsaP256",
                         hostId: hostId, capsMask: caps, createdAt: nil, revokedAt: revoked, lastSeenAt: nil)
        }
        XCTAssertEqual(CapabilityReconciler.gatewayMask(for: host, in: [device(host.deviceID.uppercased(), caps: 15)]), 15)
        XCTAssertNil(CapabilityReconciler.gatewayMask(for: host, in: [device(host.deviceID, caps: 15, revoked: "now")]))
        XCTAssertNil(CapabilityReconciler.gatewayMask(for: host, in: [device(host.deviceID, caps: 15, hostId: "Other")]))
        XCTAssertNil(CapabilityReconciler.gatewayMask(for: host, in: [device(host.deviceID, caps: 47)]))
        XCTAssertEqual(CapabilityReconciler.changes(for: [host], devices: [device(host.deviceID, caps: 7)]), [])
        XCTAssertEqual(CapabilityReconciler.changes(for: [host], devices: [device(host.deviceID, caps: 23)]).first?.capsMask, 23)
        XCTAssertTrue(CapabilityReconciler.shouldApply(.host, hostReportedOnActiveConnection: true))
        XCTAssertFalse(CapabilityReconciler.shouldApply(.gateway, hostReportedOnActiveConnection: true))
        XCTAssertTrue(CapabilityReconciler.shouldApply(.gateway, hostReportedOnActiveConnection: false))
        let replaced = CapabilityReconciler.replacing(host.withCaps(31), in: [Self.binding(routing: 5), host])
        XCTAssertEqual(replaced.map(\.capsMask), [7, 31])
    }

    func testHostCatalogCapsRefreshLiveBindingWithoutReconnecting() throws {
        let relay = EdithRelaySession()
        let session = try Self.ptySession()
        relay.installForTesting(binding: Self.binding(caps: 7), sessions: [session])
        var persisted: [HostBinding] = []
        relay.onHostCaps = { persisted.append($0) }
        XCTAssertFalse(relay.permits(.pty(Data([0x61])), in: session))
        XCTAssertFalse(relay.canSpawn)

        relay.ingestHostForTesting(catalogEnvelope(caps: 31))
        XCTAssertEqual(relay.state, .connected, "never disconnects")
        XCTAssertEqual(relay.caps.rawValue, 31)
        XCTAssertTrue(relay.binding?.matchesPinnedIdentity(Self.binding()) == true)
        XCTAssertTrue(relay.permits(.pty(Data([0x61])), in: session))
        XCTAssertTrue(relay.permits(.interrupt, in: session))
        XCTAssertTrue(relay.canSpawn)
        XCTAssertTrue(relay.hostReportedCaps)
        XCTAssertEqual(persisted.map(\.capsMask), [31])
        XCTAssertEqual(relay.sessions.map(\.id), ["a1"], "edith-host never becomes a session")

        // Same caps again: nothing to persist. An invalid mask is ignored.
        relay.ingestHostForTesting(catalogEnvelope(caps: 31, seq: 2))
        relay.ingestHostForTesting(catalogEnvelope(caps: 63, seq: 3))
        XCTAssertEqual(persisted.count, 1)
        XCTAssertEqual(relay.caps.rawValue, 31)
    }

    func testSessionDescriptorCapsRefreshDevicesWithoutSpawn() throws {
        let relay = EdithRelaySession()
        relay.installForTesting(binding: Self.binding(caps: 7), sessions: [try Self.ptySession(readOnly: true)])
        var persisted: [Int] = []
        relay.onHostCaps = { persisted.append($0.capsMask) }
        try relay.ingestSessionForTesting(descriptor("a1", seq: 5, caps: 15, readOnly: false))
        XCTAssertEqual(relay.caps.rawValue, 15)
        XCTAssertEqual(persisted, [15])
        let live = try XCTUnwrap(relay.sessions.first)
        XCTAssertFalse(live.readOnly)
        XCTAssertTrue(relay.permits(.pty(Data([0x61])), in: live))
        XCTAssertFalse(relay.canSpawn)
        // Downgrade arrives the same way.
        try relay.ingestSessionForTesting(descriptor("a1", seq: 6, caps: 7, readOnly: true))
        XCTAssertEqual(relay.caps.rawValue, 7)
        XCTAssertFalse(relay.permits(.pty(Data([0x61])), in: try XCTUnwrap(relay.sessions.first)))
    }

    func testGatewayRefreshAppliesInPlace() throws {
        let relay = EdithRelaySession()
        let original = Self.binding(caps: 7)
        relay.installForTesting(binding: original)
        relay.refreshCaps(original.withCaps(23))
        XCTAssertEqual(relay.caps.rawValue, 23)
        XCTAssertEqual(relay.state, .connected)
        relay.refreshCaps(Self.binding(caps: 31, routing: 4))
        XCTAssertEqual(relay.caps.rawValue, 23, "a different pinned identity is never applied")
    }

    func testInterruptRequiresSteerAndPtyWriteAndWritableSession() throws {
        let session = try Self.ptySession()
        let relay = EdithRelaySession()
        for (caps, expected) in [(1, false), (9, false), (5, false), (13, true), (31, true)] {
            relay.installForTesting(binding: Self.binding(caps: caps), sessions: [session])
            XCTAssertEqual(relay.permits(.interrupt, in: session), expected, "caps \(caps)")
        }
        let readOnly = try Self.ptySession(readOnly: true)
        relay.installForTesting(binding: Self.binding(caps: 31), sessions: [readOnly])
        XCTAssertFalse(relay.permits(.interrupt, in: readOnly))
        XCTAssertFalse(relay.permits(.pty(Data([1])), in: readOnly))
        XCTAssertFalse(relay.permits(.resize(cols: 80, rows: 24), in: readOnly))
        relay.installForTesting(binding: Self.binding(caps: 31), state: .retrying, sessions: [session])
        XCTAssertFalse(relay.permits(.interrupt, in: session))
    }

    func testResizeAndScrollbackGates() throws {
        var session = try Self.ptySession()
        let relay = EdithRelaySession()
        relay.installForTesting(binding: Self.binding(caps: 7), sessions: [session])
        XCTAssertFalse(relay.permits(.resize(cols: 80, rows: 24), in: session), "needs PTY_WRITE")
        relay.installForTesting(binding: Self.binding(caps: 15), sessions: [session])
        XCTAssertTrue(relay.permits(.resize(cols: 80, rows: 24), in: session))
        XCTAssertFalse(relay.permits(.resize(cols: 19, rows: 24), in: session))
        XCTAssertFalse(relay.permits(.requestScrollback(beforeSeq: nil, limit: 100), in: session),
                       "only after a Style frame proves msg_type 8")
        _ = try session.apply(SessionEnvelope(id: "a1", epoch: 9, sequence: 3, body: ["Terminal": ["Style": [
            "rev": "1", "part": 0, "total": 1, "rows": []
        ]]]))
        relay.installForTesting(binding: Self.binding(caps: 1), sessions: [session])
        XCTAssertTrue(relay.permits(.requestScrollback(beforeSeq: 10, limit: 100), in: session))
        XCTAssertFalse(relay.permits(.requestScrollback(beforeSeq: 10, limit: 201), in: session))
    }

    func testRevokingSpawnClearsCatalogAndRevokingDecideClearsGates() throws {
        let relay = EdithRelaySession()
        var session = LiveSession(id: "rpc1", epoch: 1)
        _ = try session.apply(SessionEnvelope(id: "rpc1", epoch: 1, sequence: 1,
                                              body: ["Event": ["Status": ["tier": "NativeRpc", "status": "WaitingPermission"]]]))
        let futureMs = String(Int64((Date.now.timeIntervalSince1970 + 300) * 1000))
        _ = try session.apply(SessionEnvelope(id: "rpc1", epoch: 1, sequence: 2,
                                              body: ["Event": ["DecisionGate": [
                                                  "boot_epoch": "1",
                                                  "gate_id": String(repeating: "ab", count: 16),
                                                  "operation_digest": [UInt8](repeating: 1, count: 32),
                                                  "expires_at_ms": futureMs,
                                                  "kind": "Exec",
                                                  "summary": "run tests",
                                                  "taint": ""
                                              ]]]))
        XCTAssertEqual(session.gates.count, 1)

        let original = Self.binding(caps: 31)
        relay.installForTesting(binding: original, sessions: [session])
        let fullCatalog = SessionEnvelope(id: HostEvents.sessionID, epoch: 1, sequence: 1, body: ["Event": ["Output": [
            "Text": "\u{1e}edith-host-catalog:{\"v\":1,\"host\":\"Mac\",\"caps\":31,\"agents\":[{\"id\":\"claude\",\"label\":\"Claude\",\"installed\":true,\"wrapped\":false}],\"repos\":[]}"
        ]]])
        relay.ingestHostForTesting(fullCatalog)
        XCTAssertNotNil(relay.hostCatalog)
        XCTAssertTrue(relay.canSpawn)

        // Stripped catalog with caps=7 disables spawning while keeping VIEW-level
        // host metadata (hostKind, OS, arch) for fleet/settings badges.
        let strippedCatalog = SessionEnvelope(id: HostEvents.sessionID, epoch: 1, sequence: 2, body: ["Event": ["Output": [
            "Text": "\u{1e}edith-host-catalog:{\"v\":1,\"host\":\"Mac\",\"caps\":7,\"hostKind\":\"cloud\",\"hostOs\":\"linux\",\"hostArch\":\"x86_64\",\"agents\":[],\"repos\":[]}"
        ]]])
        relay.ingestHostForTesting(strippedCatalog)
        XCTAssertEqual(relay.caps.rawValue, 7)
        XCTAssertFalse(relay.canSpawn)
        XCTAssertEqual(relay.hostCatalog?.hostKind, .cloud)
        XCTAssertEqual(relay.hostCatalog?.hostOs, "linux")
        XCTAssertEqual(relay.hostCatalog?.hostArch, "x86_64")
        XCTAssertTrue(relay.hostCatalog?.agents.isEmpty == true)

        // Revoking DECIDE (caps=1) clears stale pending gates immediately.
        relay.refreshCaps(original.withCaps(1))
        XCTAssertEqual(relay.caps.rawValue, 1)
        XCTAssertTrue(try XCTUnwrap(relay.sessions.first).gates.isEmpty)
    }
}
