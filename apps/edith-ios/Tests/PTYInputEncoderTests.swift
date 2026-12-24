import XCTest
@testable import Edith

final class PTYInputEncoderTests: XCTestCase {
    private func hex(_ data: Data) -> String { data.map { String(format: "%02X", $0) }.joined(separator: " ") }

    func testSubmissionAppendsExactlyOneCarriageReturn() throws {
        XCTAssertEqual(hex(try PTYInputEncoder.submission("hello")), "68 65 6C 6C 6F 0D")
        for draft in ["hello\n", "hello\r\n", "hello\n\n", "hello\r", "hello\r\n\r\n"] {
            XCTAssertEqual(hex(try PTYInputEncoder.submission(draft)), "68 65 6C 6C 6F 0D", draft.debugDescription)
        }
        XCTAssertEqual(try PTYInputEncoder.submission("  ls -la "), Data("  ls -la \r".utf8), "spaces preserved")
        XCTAssertEqual(try PTYInputEncoder.submission("café 漢字"), Data("café 漢字\r".utf8))
    }

    func testSubmissionRejectsUnsafeOrAmbiguousDrafts() {
        XCTAssertThrowsError(try PTYInputEncoder.submission("")) { XCTAssertEqual($0 as? PTYInputEncoder.InputError, .empty) }
        XCTAssertThrowsError(try PTYInputEncoder.submission(" \n\t ")) { XCTAssertEqual($0 as? PTYInputEncoder.InputError, .empty) }
        XCTAssertThrowsError(try PTYInputEncoder.submission("rm -rf a\nrm -rf b")) {
            XCTAssertEqual($0 as? PTYInputEncoder.InputError, .multiline)
        }
        XCTAssertThrowsError(try PTYInputEncoder.submission("\u{1b}[A")) {
            XCTAssertEqual($0 as? PTYInputEncoder.InputError, .disallowedCharacters)
        }
        XCTAssertThrowsError(try PTYInputEncoder.submission("abc\u{202E}def")) {
            XCTAssertEqual($0 as? PTYInputEncoder.InputError, .disallowedCharacters)
        }
        XCTAssertThrowsError(try PTYInputEncoder.submission("a\tb")) {
            XCTAssertEqual($0 as? PTYInputEncoder.InputError, .disallowedCharacters)
        }
        XCTAssertEqual(PTYInputEncoder.issue(for: "ok"), nil)
        XCTAssertEqual(PTYInputEncoder.issue(for: "a\nb"), .multiline)
    }

    func testSubmissionByteLimitReservesEnter() throws {
        XCTAssertEqual(try PTYInputEncoder.submission(String(repeating: "a", count: 4095)).count, 4096)
        XCTAssertThrowsError(try PTYInputEncoder.submission(String(repeating: "a", count: 4096))) {
            XCTAssertEqual($0 as? PTYInputEncoder.InputError, .tooLarge)
        }
        XCTAssertThrowsError(try PTYInputEncoder.submission(String(repeating: "é", count: 2048))) {
            XCTAssertEqual($0 as? PTYInputEncoder.InputError, .tooLarge)
        }
    }

    func testConvertToOneLineIsExplicitAndClean() throws {
        XCTAssertEqual(PTYInputEncoder.singleLine("fix the tests\n\n  then\trun them\r\n"), "fix the tests then run them")
        XCTAssertEqual(try PTYInputEncoder.submission(PTYInputEncoder.singleLine("a\nb")), Data("a b\r".utf8))
    }

    func testQuickKeysSendExactBytes() {
        let expected: [QuickKey: [UInt8]] = [
            .escape: [0x1b], .tab: [0x09], .shiftTab: [0x1b, 0x5b, 0x5a], .controlC: [0x03],
            .up: [0x1b, 0x5b, 0x41], .down: [0x1b, 0x5b, 0x42], .left: [0x1b, 0x5b, 0x44],
            .right: [0x1b, 0x5b, 0x43], .enter: [0x0d], .yes: [0x79], .no: [0x6e]
        ]
        XCTAssertEqual(QuickKey.allCases.count, 11)
        for key in QuickKey.allCases {
            XCTAssertEqual(Array(key.bytes), expected[key], key.label)
            XCTAssertFalse(key.accessibilityLabel.isEmpty)
        }
        // Raw y/n: never followed by Enter, so single-key prompts can't double-confirm.
        XCTAssertFalse(QuickKey.yes.bytes.contains(0x0d))
        XCTAssertFalse(QuickKey.no.bytes.contains(0x0d))
        XCTAssertEqual(Set(QuickKey.allCases.map(\.label)).count, 11)
    }
}
