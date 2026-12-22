import CryptoKit
import XCTest
@testable import Edith

final class EdithMobileFFITests: XCTestCase {
    private func hex<S: Sequence>(_ bytes: S) -> String where S.Element == UInt8 {
        bytes.map { String(format: "%02x", $0) }.joined()
    }

    func testABIAndBLELimits() {
        XCTAssertEqual(MobileFFI.abiVersion, 1)
        XCTAssertEqual(MobileFFI.errorMessage(3), "protocol error")
        XCTAssertEqual(MobileFFI.blePayloadLimit(attMTU: 3), 0)
        XCTAssertEqual(MobileFFI.blePayloadLimit(attMTU: 23), 12)
        XCTAssertEqual(MobileFFI.blePayloadLimit(attMTU: .max), 232)
    }

    func testFanOut() throws {
        let metrics = try MobileFFI.computeFanOut(meanNeglectMS: 3_000, meanInteractionMS: 1_000)
        XCTAssertEqual(metrics.fanOut, 4)
        XCTAssertEqual(metrics.attentionDemand, 0.25)
        let zero = try MobileFFI.computeFanOut(meanNeglectMS: 10, meanInteractionMS: 0)
        XCTAssertEqual(zero.fanOut, 0)
        XCTAssertEqual(zero.attentionDemand, 0)
        XCTAssertThrowsError(try MobileFFI.computeFanOut(meanNeglectMS: 0.5, meanInteractionMS: 1))
    }

    // Independent golden values from edith-proto/src/signing.rs.
    func testOperationDigestAndSigningBytes() throws {
        let operation = try JSONSerialization.data(withJSONObject: [
            "harness": "codex", "tool_name": "exec", "argv": ["printf", "%s", "café"],
            "cwd": "/tmp", "repo": "repo", "content_sha256": Array(repeating: 5, count: 32),
            "env_delta": [["Z", "0"], ["A", "1"]]
        ] as [String: Any])
        let digest = try MobileFFI.operationDigest(operation)
        XCTAssertEqual(hex(digest), "d7d2dc49e331d4a4451f46a6c10e9570f47b28d2bc11a9e0df88af8b0d964442")
        let context = try JSONSerialization.data(withJSONObject: [
            "host_ed25519_pub": Array(repeating: 1, count: 32),
            "boot_epoch": "2", "session_id": "session", "session_epoch": "3"
        ] as [String: Any])
        let decision = try JSONSerialization.data(withJSONObject: [
            "gate_id": "00112233445566778899aabbccddeeff", "operation_digest": Array(digest),
            "decision": ["Reply": "yes"], "gate_expires_at_ms": 1_700_000_000_000, "repo": "repo",
            "device_id": Array(repeating: 4, count: 16), "nonce": Array(repeating: 5, count: 16),
            "signature": ["alg": "EcdsaP256", "bytes": Array(repeating: 0, count: 64)] as [String: Any]
        ] as [String: Any])
        let bytes = try MobileFFI.gateSigningBytes(context: context, decision: decision)
        XCTAssertEqual(hex(SHA256.hash(data: bytes)),
                       "672512cb6874436201bf610646b65a7d110dbe4056f45f43257d9b33eb094afb")
    }

    func testEpaperProjectionPreventsTruncatedApproval() throws {
        let gate = try JSONSerialization.data(withJSONObject: [
            "boot_epoch": String(UInt64.max), "gate_id": String(repeating: "ab", count: 16),
            "operation_digest": Array(repeating: 1, count: 32), "expires_at_ms": 60_000,
            "kind": "Exec", "summary": String(repeating: "界", count: 150), "taint": "UNTRUSTED_FILE"
        ] as [String: Any])
        let result = try MobileFFI.projectGateForEpaper(gate)
        let view = try XCTUnwrap(JSONSerialization.jsonObject(with: result) as? [String: Any])
        XCTAssertEqual(view["is_truncated"] as? Bool, true)
        XCTAssertEqual(view["allow_device_approve"] as? Bool, false)
    }

    func testP256LowSNormalization() throws {
        let high = Data(repeating: 0x90, count: 64)
        let low = try MobileFFI.normalizeP256LowS(high)
        XCTAssertEqual(low.count, 64)
        XCTAssertEqual(low.prefix(32), high.prefix(32))
        XCTAssertTrue(low.suffix(32).lexicographicallyPrecedes(high.suffix(32)))
        XCTAssertEqual(try MobileFFI.normalizeP256LowS(low), low)
        XCTAssertThrowsError(try MobileFFI.normalizeP256LowS(Data(repeating: 0, count: 64)))
        XCTAssertThrowsError(try MobileFFI.normalizeP256LowS(high.dropLast()))
    }

    func testRelayFramesAndWireLayout() throws {
        let route = Data(repeating: 0xab, count: 32)
        let header = RelayWireCodec.Header(
            routingID: route, sessionEpoch: 0x0102_0304_0506_0708, seq: 0x1234, flags: 0xfe
        )
        let frames: [RelayWireCodec.Frame] = [
            .auth("café"), .packet(header: header, ciphertext: Data([0x55])),
            .resume(routingID: route, sessionEpoch: 9, afterSeq: .max), .ping, .pong, .error(404)
        ]
        for (index, frame) in frames.enumerated() {
            let bytes = try RelayWireCodec.encode(frame)
            XCTAssertEqual(bytes.prefix(4), Data([1, 0, UInt8(index + 1), 0]))
            XCTAssertEqual(try RelayWireCodec.decode(bytes), frame)
            for end in 0..<bytes.count {
                XCTAssertThrowsError(try RelayWireCodec.decode(bytes.prefix(end)))
            }
            XCTAssertThrowsError(try RelayWireCodec.decode(bytes + Data([0])))
        }
        let packet = try RelayWireCodec.encode(frames[1])
        XCTAssertEqual(packet, Data([1, 0, 2, 0, 54, 0, 0, 0]) + route + Data([
            8, 7, 6, 5, 4, 3, 2, 1, 0x34, 0x12, 0, 0, 0, 0, 0, 0, 0xfe, 1, 0, 0, 0, 0x55
        ]))
    }

    func testRelayWireBounds() throws {
        for bytes: [UInt8] in [
            [2, 0, 4, 0, 0, 0, 0, 0], [1, 0, 7, 0, 0, 0, 0, 0],
            [1, 0, 4, 0, 1, 0, 0, 0, 1], [1, 0, 1, 0, 5, 0, 0, 0, 1, 0, 0, 0, 255],
            [1, 0, 1, 0, 4, 0, 0, 0, 0, 0, 0, 0], [1, 0, 1, 0, 4, 0, 0, 0, 255, 255, 255, 255]
        ] {
            XCTAssertThrowsError(try RelayWireCodec.decode(Data(bytes)))
        }
        XCTAssertThrowsError(try RelayWireCodec.encode(.resume(routingID: Data(), sessionEpoch: 0, afterSeq: 1)))
        XCTAssertThrowsError(try RelayWireCodec.encode(.auth("")))
        let token = String(repeating: "x", count: 65_988)
        XCTAssertEqual(try RelayWireCodec.encode(.auth(token)).count, 66_000)
        XCTAssertThrowsError(try RelayWireCodec.encode(.auth(token + "x")))
        let header = RelayWireCodec.Header(routingID: Data(count: 32), sessionEpoch: 1, seq: 2, flags: 0)
        let maximum = RelayWireCodec.Frame.packet(header: header, ciphertext: Data(count: 65_543))
        XCTAssertEqual(try RelayWireCodec.decode(RelayWireCodec.encode(maximum)), maximum)
        XCTAssertThrowsError(try RelayWireCodec.encode(.packet(header: header, ciphertext: Data(count: 65_544))))
    }

    func testRoutingID() {
        XCTAssertEqual(hex(GatewayClient.routingID(for: "AbC-01_")),
                       "6d2e0f2803a0f73f216754c5907d706f560ca86bda5ad675f0f5013199c16bfe")
    }

    func testNoiseIKInitiatorIsSingleUse() throws {
        let host = Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation
        var secret = Curve25519.KeyAgreement.PrivateKey().rawRepresentation
        defer { secret.resetBytes(in: 0..<secret.count) }
        let pending = try NoiseInitiator(secret: secret, host: host)
        XCTAssertEqual(pending.message1.count, 96)
        XCTAssertThrowsError(try pending.finish(Data(count: 48)))
        XCTAssertThrowsError(try pending.finish(Data(count: 48))) { error in
            XCTAssertEqual((error as? MobileFFIError)?.code, 2)
        }
        pending.close()
        XCTAssertThrowsError(try NoiseInitiator(secret: secret, host: host.dropLast()))
    }

    func testEnvelopeRoundTrip() throws {
        let input = Data(#"{"session_id":"s","session_epoch":2,"seq":3,"timestamp_ms":4,"body":"Ping"}"#.utf8)
        let encoded = try MobileFFI.encodeEnvelope(input)
        XCTAssertEqual(encoded, Data([1, 0, 6, 0, 6, 0, 0, 0, 1, 115, 2, 3, 8, 5]))
        XCTAssertEqual(try MobileFFI.decodeEnvelope(encoded), input)
        var unknown = encoded
        unknown[2] = 0xff
        XCTAssertEqual(try MobileFFI.decodeEnvelope(unknown), Data("null".utf8))
        XCTAssertThrowsError(try MobileFFI.decodeEnvelope(unknown + Data([0])))
        XCTAssertThrowsError(try MobileFFI.encodeEnvelope(Data()))
    }
}
