// Include edith_mobile.h in the target's bridging header and link edith_mobile_ffi.
import Foundation

public struct EdithError: LocalizedError, Equatable {
    public let code: Int32
    public init(code: Int32) { self.code = code }
    public var errorDescription: String? { String(cString: edith_error_message(code)) }
}

private func check(_ code: Int32) throws {
    guard code == EDITH_OK else { throw EdithError(code: code) }
}

private func withInput<T>(
    _ data: Data, _ body: (UnsafePointer<UInt8>, Int) throws -> T
) throws -> T {
    // The ABI requires a non-null pointer even for empty Noise plaintext.
    if data.isEmpty {
        return try withUnsafePointer(to: UInt8(0)) { try body($0, 0) }
    }
    return try data.withUnsafeBytes { bytes in
        guard let base = bytes.bindMemory(to: UInt8.self).baseAddress else {
            throw EdithError(code: Int32(EDITH_ERR_NULL))
        }
        return try body(base, bytes.count)
    }
}

private func ownedBytes(_ call: (UnsafeMutablePointer<EdithBytes>) -> Int32) throws -> Data {
    var bytes = EdithBytes()
    try check(call(&bytes))
    defer { _ = edith_bytes_free(bytes) }
    if bytes.len == 0 { return Data() }
    guard let ptr = bytes.ptr, bytes.len > 0, bytes.len <= bytes.cap else {
        throw EdithError(code: Int32(EDITH_ERR_PROTO))
    }
    return Data(bytes: ptr, count: bytes.len)
}

public enum EdithMobile {
    public enum DisplayProfile: UInt8, Sendable {
        case richMobile = 0
        case epaper296x128 = 1
    }

    public static var abiVersion: UInt32 { edith_abi_version() }

    public static func blePayloadLimit(attMTU: UInt16) -> Int {
        edith_ble_payload_limit(attMTU)
    }

    public static func computeFanOut(
        meanNeglectMS: Double, meanInteractionMS: Double
    ) throws -> (fanOut: Double, attentionDemand: Double) {
        var fanOut = 0.0, demand = 0.0
        try check(edith_compute_fan_out(meanNeglectMS, meanInteractionMS, &fanOut, &demand))
        return (fanOut, demand)
    }

    public static func projectGateForEpaper(_ gateJSON: Data) throws -> Data {
        try withInput(gateJSON) { gate, count in
            try ownedBytes { edith_project_gate_for_epaper(gate, count, $0) }
        }
    }

    public static func operationDigest(_ operationJSON: Data) throws -> Data {
        try withInput(operationJSON) { operation, count in
            var digest = [UInt8](repeating: 0, count: 32)
            try check(edith_compute_operation_digest(operation, count, &digest))
            return Data(digest)
        }
    }

    public static func gateSigningBytes(contextJSON: Data, decisionJSON: Data) throws -> Data {
        try withInput(contextJSON) { context, contextCount in
            try withInput(decisionJSON) { decision, decisionCount in
                try ownedBytes {
                    edith_gate_signing_bytes(context, contextCount, decision, decisionCount, $0)
                }
            }
        }
    }

    /// Accepts and returns a raw 64-byte P-256 r || s signature.
    public static func normalizeP256LowS(_ signature: Data) throws -> Data {
        guard signature.count == 64 else { throw EdithError(code: Int32(EDITH_ERR_INVALID_ARG)) }
        return try withInput(signature) { sig, _ in
            var result = [UInt8](repeating: 0, count: 64)
            try check(edith_normalize_p256_low_s(sig, &result))
            return Data(result)
        }
    }

    public static func encodeEnvelope(
        _ envelopeJSON: Data, profile: DisplayProfile = .richMobile
    ) throws -> Data {
        try withInput(envelopeJSON) { json, count in
            try ownedBytes { edith_encode_envelope(json, count, profile.rawValue, $0) }
        }
    }

    /// Decode authenticated plaintext. Unknown message types yield JSON null.
    public static func decodeEnvelope(
        _ frame: Data, profile: DisplayProfile = .richMobile
    ) throws -> Data {
        try withInput(frame) { bytes, count in
            try ownedBytes { edith_decode_envelope(bytes, count, profile.rawValue, $0) }
        }
    }

    public final class NoiseInitiator: Sendable {
        private let handle: NativeHandle
        public let message1: Data

        /// Start a fresh IK handshake with the paired device secret and pinned host X25519 key.
        public init(staticSecret: Data, hostPublicKey: Data) throws {
            var pending: OpaquePointer?
            message1 = try withInput(staticSecret) { secret, secretCount in
                try withInput(hostPublicKey) { host, hostCount in
                    try ownedBytes {
                        edith_noise_initiator_start(secret, secretCount, host, hostCount, &pending, $0)
                    }
                }
            }
            handle = try NativeHandle(pending, free: edith_noise_initiator_free)
        }

        /// Consumes this handshake even if authentication fails.
        public func finish(_ message2: Data) throws -> Transport {
            try handle.use(once: true) { pending in
                try withInput(message2) { bytes, count in
                    var transport: OpaquePointer?
                    try check(edith_noise_initiator_finish(pending, bytes, count, &transport))
                    return try Transport(transport)
                }
            }
        }

        public func close() { handle.close() }
    }

    public final class Transport: Sendable {
        private let handle: NativeHandle

        fileprivate init(_ transport: OpaquePointer?) throws {
            handle = try NativeHandle(transport, free: edith_transport_free)
        }

        public func encrypt(_ plaintext: Data) throws -> Data {
            try handle.use { transport in
                try withInput(plaintext) { bytes, count in
                    try ownedBytes { edith_transport_encrypt(transport, bytes, count, $0) }
                }
            }
        }

        public func decrypt(_ frame: Data) throws -> Data {
            try handle.use { transport in
                try withInput(frame) { bytes, count in
                    try ownedBytes { edith_transport_decrypt(transport, bytes, count, $0) }
                }
            }
        }

        public func close() { handle.close() }
    }
}

// Serialize all native state access, including destruction and single-use finish.
private final class NativeHandle: @unchecked Sendable {
    private let lock = NSLock()
    private var pointer: OpaquePointer?
    private let free: (OpaquePointer) -> Int32

    init(_ pointer: OpaquePointer?, free: @escaping (OpaquePointer) -> Int32) throws {
        guard let pointer else { throw EdithError(code: Int32(EDITH_ERR_NULL)) }
        self.pointer = pointer
        self.free = free
    }

    func use<T>(once: Bool = false, _ body: (OpaquePointer) throws -> T) throws -> T {
        lock.lock()
        defer { lock.unlock() }
        guard let pointer else { throw EdithError(code: Int32(EDITH_ERR_INVALID_ARG)) }
        defer { if once { releaseLocked() } }
        return try body(pointer)
    }

    func close() {
        lock.lock()
        defer { lock.unlock() }
        releaseLocked()
    }

    private func releaseLocked() {
        if let pointer {
            self.pointer = nil
            _ = free(pointer)
        }
    }

    deinit { close() }
}
