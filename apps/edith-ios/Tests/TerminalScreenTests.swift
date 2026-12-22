import XCTest
@testable import Edith

final class TerminalScreenTests: XCTestCase {
    private let full: [String: Any] = [
        "rev": "130", "base_rev": NSNull(), "cols": 160, "rows": 2, "cursor_row": 1, "cursor_col": 130,
        "dirty_rows": [["row": 0, "text": "café"], ["row": 1, "text": "ok"]]
    ]

    private func chunk(_ bytes: Data, part: Int = 0, total: Int = 1) -> [String: Any] {
        ["snapshot_id": String(UInt64.max), "rev": "130", "part": part, "total": total, "data": Array(bytes)]
    }

    // Get actual postcard bytes from Rust. The fixture's envelope header takes
    // 8 bytes, then id, epoch, seq, timestamp and three discriminants take 8.
    private func snapshotBytes() throws -> Data {
        let input = try JSONSerialization.data(withJSONObject: [
            "session_id": "s", "session_epoch": 2, "seq": 3, "timestamp_ms": 4,
            "body": ["Event": ["Output": ["TerminalPatch": full]]]
        ] as [String: Any])
        return Data(try MobileFFI.encodeEnvelope(input).dropFirst(16))
    }

    func testOutOfOrderSnapshotIsAtomicAndIdempotent() throws {
        var screen = TerminalScreen()
        let bytes = try snapshotBytes()
        let tail = chunk(bytes.suffix(8), part: 1, total: 2)
        try screen.append(chunk: tail)
        try screen.append(chunk: tail)
        XCTAssertNil(screen.revision)
        XCTAssertThrowsError(try screen.append(chunk: chunk(Data([1]), part: 1, total: 2)))
        try screen.append(chunk: chunk(bytes.dropLast(8), total: 2))
        XCTAssertEqual(screen.revision, 130)
        XCTAssertEqual(screen.lines, ["café", "ok"])
        XCTAssertEqual(screen.cols, 160)
        XCTAssertEqual(screen.cursorRow, 1)
        XCTAssertEqual(screen.cursorCol, 130)
        try screen.append(chunk: tail)
        XCTAssertEqual(screen.revision, 130)
    }

    func testDeltaPreservesCleanRowsAndRequiresExactBase() throws {
        var screen = TerminalScreen()
        var delta = full
        delta["base_rev"] = 130
        delta["rev"] = String(UInt64.max)
        delta["dirty_rows"] = [["row": 1, "text": "done"]]
        XCTAssertThrowsError(try screen.apply(patch: delta))
        try screen.apply(patch: full)
        var broken = delta
        broken["base_rev"] = "129"
        XCTAssertThrowsError(try screen.apply(patch: broken))
        broken["base_rev"] = "130"
        broken["dirty_rows"] = [["row": 0, "text": "oops"], ["row": 0, "text": "again"]]
        XCTAssertThrowsError(try screen.apply(patch: broken))
        XCTAssertEqual(screen.revision, 130)
        XCTAssertEqual(screen.lines, ["café", "ok"])
        try screen.apply(patch: delta)
        try screen.apply(patch: full)
        XCTAssertEqual(screen.lines, ["café", "done"])
        XCTAssertEqual(screen.revision, .max)
    }

    func testMalformedSnapshotsDoNotCommit() throws {
        var screen = TerminalScreen()
        let bytes = try snapshotBytes()
        for end in 0..<bytes.count {
            XCTAssertThrowsError(try screen.append(chunk: chunk(bytes.prefix(end))))
        }
        XCTAssertThrowsError(try screen.append(chunk: chunk(bytes, part: 1)))
        XCTAssertThrowsError(try screen.append(chunk: chunk(bytes, total: 1025)))
        XCTAssertThrowsError(try screen.append(chunk: chunk(Data(count: 48 * 1024 + 1))))
        XCTAssertThrowsError(try screen.append(chunk: chunk(bytes + Data([0]))))
        XCTAssertThrowsError(try screen.append(chunk: chunk(Data(repeating: 0xff, count: 10))))
        for index in [0, 2, bytes.count - 1] {
            var bad = bytes
            bad[index] = 0xff
            XCTAssertThrowsError(try screen.append(chunk: chunk(bad)))
        }
        XCTAssertNil(screen.revision)
        try screen.append(chunk: chunk(bytes))
        XCTAssertEqual(screen.lines, ["café", "ok"])
    }
}
