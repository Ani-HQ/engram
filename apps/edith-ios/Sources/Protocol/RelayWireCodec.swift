import Foundation

/// One blind-relay frame per binary WebSocket message. The inner encrypted
/// envelope is a different wire format, handled by MobileFFI.
enum RelayWireCodec {
    static let maxFrameBytes = 66_000
    static let maxCiphertextBytes = 8 + 65_519 + 16  // Noise counter, plaintext, tag
    private static let maxTokenBytes = maxFrameBytes - 8 - 4
    private static let version: UInt16 = 1

    enum CodecError: Error {
        case invalidLength, invalidVersion, invalidUTF8, unknownTag
    }

    struct Header: Equatable {
        let routingID: Data
        let sessionEpoch: UInt64
        let seq: UInt64
        let flags: UInt8
    }

    enum Frame: Equatable, CustomStringConvertible {
        case auth(String)
        case packet(header: Header, ciphertext: Data)
        case resume(routingID: Data, sessionEpoch: UInt64, afterSeq: UInt64)
        case ping, pong
        case error(UInt16)

        // Keep bearer tokens, routes and packet contents out of diagnostics.
        var description: String {
            switch self {
            case .auth: "Auth"
            case .packet: "Packet"
            case .resume: "Resume"
            case .ping: "Ping"
            case .pong: "Pong"
            case .error: "Error"
            }
        }
    }

    private enum Tag: UInt16 {
        case auth = 1, packet, resume, ping, pong, error
    }

    static func encode(_ frame: Frame) throws -> Data {
        let tag: Tag
        var body = Data()
        switch frame {
        case let .auth(token):
            tag = .auth
            let count = token.utf8.count
            guard (1...maxTokenBytes).contains(count) else { throw CodecError.invalidLength }
            body.appendLE(UInt32(count))
            body.append(contentsOf: token.utf8)
        case let .packet(header, ciphertext):
            tag = .packet
            guard header.routingID.count == 32,
                  (1...maxCiphertextBytes).contains(ciphertext.count) else { throw CodecError.invalidLength }
            body.append(header.routingID)
            body.appendLE(header.sessionEpoch)
            body.appendLE(header.seq)
            body.append(header.flags)
            body.appendLE(UInt32(ciphertext.count))
            body.append(ciphertext)
        case let .resume(routingID, sessionEpoch, afterSeq):
            tag = .resume
            guard routingID.count == 32 else { throw CodecError.invalidLength }
            body.append(routingID)
            body.appendLE(sessionEpoch)
            body.appendLE(afterSeq)
        case .ping:
            tag = .ping
        case .pong:
            tag = .pong
        case let .error(code):
            tag = .error
            body.appendLE(code)
        }
        var output = Data(capacity: 8 + body.count)
        output.appendLE(version)
        output.appendLE(tag.rawValue)
        output.appendLE(UInt32(body.count))
        output.append(body)
        return output
    }

    static func decode(_ data: Data) throws -> Frame {
        guard data.count <= maxFrameBytes else { throw CodecError.invalidLength }
        var input = data
        guard try input.readLE(UInt16.self) == version else { throw CodecError.invalidVersion }
        let rawTag = try input.readLE(UInt16.self)
        let length = try input.readLE(UInt32.self)
        guard length == input.count else { throw CodecError.invalidLength }
        guard let tag = Tag(rawValue: rawTag) else { throw CodecError.unknownTag }
        let frame: Frame
        switch tag {
        case .auth:
            let bytes = try input.readBlob(max: maxTokenBytes)
            guard let token = String(bytes: bytes, encoding: .utf8) else { throw CodecError.invalidUTF8 }
            frame = .auth(token)
        case .packet:
            let header = try Header(
                routingID: input.take(32),
                sessionEpoch: input.readLE(UInt64.self),
                seq: input.readLE(UInt64.self),
                flags: input.readLE(UInt8.self)
            )
            frame = try .packet(header: header, ciphertext: input.readBlob(max: maxCiphertextBytes))
        case .resume:
            frame = try .resume(
                routingID: input.take(32),
                sessionEpoch: input.readLE(UInt64.self),
                afterSeq: input.readLE(UInt64.self)
            )
        case .ping:
            frame = .ping
        case .pong:
            frame = .pong
        case .error:
            frame = try .error(input.readLE(UInt16.self))
        }
        guard input.isEmpty else { throw CodecError.invalidLength }
        return frame
    }
}

private extension Data {
    mutating func appendLE<T: FixedWidthInteger>(_ value: T) {
        Swift.withUnsafeBytes(of: value.littleEndian) { append(contentsOf: $0) }
    }

    mutating func readLE<T: FixedWidthInteger>(_ type: T.Type) throws -> T {
        let width = MemoryLayout<T>.size
        guard count >= width else { throw RelayWireCodec.CodecError.invalidLength }
        let raw = withUnsafeBytes { $0.loadUnaligned(as: type) }
        removeFirst(width)
        return T(littleEndian: raw)
    }

    mutating func take(_ length: Int) throws -> Data {
        guard count >= length else { throw RelayWireCodec.CodecError.invalidLength }
        defer { removeFirst(length) }
        return Data(prefix(length))
    }

    // Blobs are always the last field. Validate the entire remainder first.
    mutating func readBlob(max: Int) throws -> Data {
        let length = Int(try readLE(UInt32.self))
        guard (1...max).contains(length), length == count else { throw RelayWireCodec.CodecError.invalidLength }
        return try take(length)
    }
}
