import EdithMobileFFI
import Foundation

struct MobileFFIError: LocalizedError, Equatable {
    let code: Int32

    var errorDescription: String? { MobileFFI.errorMessage(code) }
    fileprivate static let invalidArgument = Self(code: Int32(EDITH_ERR_INVALID_ARG))
    fileprivate static let invalidOutput = Self(code: Int32(EDITH_ERR_PROTO))
}

private func check(_ status: Int32) throws {
    guard status == EDITH_OK else { throw MobileFFIError(code: status) }
}

private extension Data {
    func withInput<T>(_ call: (UnsafePointer<UInt8>, Int) throws -> T) rethrows -> T {
        // Rust also requires a live, non-null pointer for an empty plaintext.
        if isEmpty {
            return try withUnsafePointer(to: UInt8(0)) { try call($0, 0) }
        }
        return try withUnsafeBytes { buffer in
            try call(buffer.bindMemory(to: UInt8.self).baseAddress!, buffer.count)
        }
    }
}

// The ABI owns every output allocation. Copy before releasing it, including
// zero-length results whose capacity and original pointer must stay intact.
private func ownedBytes(_ call: (UnsafeMutablePointer<EdithBytes>) -> Int32) throws -> Data {
    var output = EdithBytes()
    defer { _ = edith_bytes_free(output) }
    try check(call(&output))
    guard output.len != 0 else { return Data() }
    guard let bytes = output.ptr, output.len > 0, output.len <= output.cap else {
        throw MobileFFIError.invalidOutput
    }
    return Data(bytes: bytes, count: output.len)
}

enum MobileFFI {
    enum Profile: UInt8 {
        case richMobile = 0
        case epaper296x128 = 1
    }

    static var abiVersion: UInt32 { edith_abi_version() }

    static func errorMessage(_ code: Int32) -> String {
        String(cString: edith_error_message(code))
    }

    static func blePayloadLimit(attMTU: UInt16) -> Int {
        edith_ble_payload_limit(attMTU)
    }

    static func computeFanOut(
        meanNeglectMS: Double, meanInteractionMS: Double
    ) throws -> (fanOut: Double, attentionDemand: Double) {
        var fanOut = 0.0, demand = 0.0
        try check(edith_compute_fan_out(meanNeglectMS, meanInteractionMS, &fanOut, &demand))
        return (fanOut, demand)
    }

    static func projectGateForEpaper(_ gateJSON: Data) throws -> Data {
        try gateJSON.withInput { gate, count in
            try ownedBytes { edith_project_gate_for_epaper(gate, count, $0) }
        }
    }

    static func operationDigest(_ operationJSON: Data) throws -> Data {
        try operationJSON.withInput { operation, count in
            var digest = [UInt8](repeating: 0, count: 32)
            try check(edith_compute_operation_digest(operation, count, &digest))
            return Data(digest)
        }
    }

    static func gateSigningBytes(context: Data, decision: Data) throws -> Data {
        try context.withInput { ctx, ctxLength in
            try decision.withInput { value, length in
                try ownedBytes { edith_gate_signing_bytes(ctx, ctxLength, value, length, $0) }
            }
        }
    }

    static func normalizeP256LowS(_ signature: Data) throws -> Data {
        guard signature.count == 64 else { throw MobileFFIError.invalidArgument }
        return try signature.withInput { sig, _ in
            var result = [UInt8](repeating: 0, count: 64)
            try check(edith_normalize_p256_low_s(sig, &result))
            return Data(result)
        }
    }

    static func encodeEnvelope(_ json: Data, profile: Profile = .richMobile) throws -> Data {
        try json.withInput { bytes, count in
            try ownedBytes { edith_encode_envelope(bytes, count, profile.rawValue, $0) }
        }
    }

    static func decodeEnvelope(_ frame: Data, profile: Profile = .richMobile) throws -> Data {
        try frame.withInput { bytes, count in
            try ownedBytes { edith_decode_envelope(bytes, count, profile.rawValue, $0) }
        }
    }
}

final class NoiseInitiator: Sendable {
    private let handle: NativeHandle
    let message1: Data

    // The caller retains the key and clears its temporary raw representation.
    init(secret: Data, host: Data) throws {
        guard secret.count == 32, host.count == 32 else { throw MobileFFIError.invalidArgument }
        var pending: OpaquePointer?
        do {
            message1 = try secret.withInput { key, keyLength in
                try host.withInput { pin, pinLength in
                    try ownedBytes {
                        edith_noise_initiator_start(key, keyLength, pin, pinLength, &pending, $0)
                    }
                }
            }
            guard let pending, message1.count == 96 else { throw MobileFFIError.invalidOutput }
            handle = NativeHandle(pending, free: edith_noise_initiator_free)
        } catch {
            if let pending { _ = edith_noise_initiator_free(pending) }
            throw error
        }
    }

    func finish(_ message2: Data) throws -> NoiseTransport {
        try handle.use(consuming: true) { initiator in
            try message2.withInput { bytes, count in
                var transport: OpaquePointer?
                try check(edith_noise_initiator_finish(initiator, bytes, count, &transport))
                guard let transport else { throw MobileFFIError.invalidOutput }
                return NoiseTransport(transport)
            }
        }
    }

    func close() { handle.close() }
}

final class NoiseTransport: Sendable {
    private let handle: NativeHandle

    fileprivate init(_ pointer: OpaquePointer) {
        handle = NativeHandle(pointer, free: edith_transport_free)
    }

    func encrypt(_ plaintext: Data) throws -> Data {
        try handle.use { transport in
            try plaintext.withInput { bytes, count in
                try ownedBytes { edith_transport_encrypt(transport, bytes, count, $0) }
            }
        }
    }

    func decrypt(_ frame: Data) throws -> Data {
        try handle.use { transport in
            try frame.withInput { bytes, count in
                try ownedBytes { edith_transport_decrypt(transport, bytes, count, $0) }
            }
        }
    }

    func close() { handle.close() }
}

// All access to a Rust handle is serialized, including single-use handshake
// completion (even on failure), explicit disconnect and deinitialization.
private final class NativeHandle: @unchecked Sendable {
    private let lock = NSLock()
    private var pointer: OpaquePointer?
    private let free: (OpaquePointer) -> Int32

    init(_ pointer: OpaquePointer, free: @escaping (OpaquePointer) -> Int32) {
        self.pointer = pointer
        self.free = free
    }

    func use<T>(consuming: Bool = false, _ body: (OpaquePointer) throws -> T) throws -> T {
        try lock.withLock {
            guard let pointer else { throw MobileFFIError.invalidArgument }
            defer { if consuming { releaseLocked() } }
            return try body(pointer)
        }
    }

    func close() { lock.withLock { releaseLocked() } }

    private func releaseLocked() {
        if let pointer {
            self.pointer = nil
            _ = free(pointer)
        }
    }

    deinit { close() }
}
