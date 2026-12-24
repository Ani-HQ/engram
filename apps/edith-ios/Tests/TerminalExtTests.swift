import XCTest
@testable import Edith

final class TerminalExtTests: XCTestCase {
    private func fullPatch(rev: String, rows: [String], cols: Int = 40, cursor: (Int, Int) = (0, 0)) -> [String: Any] {
        ["rev": rev, "base_rev": NSNull(), "cols": cols, "rows": rows.count,
         "cursor_row": cursor.0, "cursor_col": cursor.1,
         "dirty_rows": rows.enumerated().map { ["row": $0.offset, "text": $0.element] }]
    }

    private func run(_ start: Int, _ len: Int, fg: UInt32 = 0, bg: UInt32 = 0, attrs: Int = 0) -> [String: Any] {
        ["start": start, "len": len, "fg": fg, "bg": bg, "attrs": attrs]
    }

    private func style(rev: String, rows: [[String: Any]], scrolled: Any? = nil, part: Int = 0, total: Int = 1) -> WireObject {
        var body: WireObject = ["rev": rev, "part": part, "total": total, "rows": rows]
        if let scrolled { body["scrolled"] = scrolled }
        return body
    }

    private func line(_ seq: UInt64, _ text: String, runs: [[String: Any]] = []) -> [String: Any] {
        ["seq": String(seq), "text": text, "runs": runs]
    }

    // MARK: Colors and attributes

    func testColorEncodingMatchesLockedContract() {
        XCTAssertEqual(TerminalColor(wire: 0), .default)
        XCTAssertEqual(TerminalColor(wire: 1), .ansi(0))
        XCTAssertEqual(TerminalColor(wire: 16), .ansi(15))
        XCTAssertNil(TerminalColor(wire: 17))
        XCTAssertEqual(TerminalColor(wire: 0x0100_0005), .ansi(5))
        XCTAssertEqual(TerminalColor(wire: 0x0100_00c8), .indexed(200))
        XCTAssertNil(TerminalColor(wire: 0x0100_0100))
        XCTAssertEqual(TerminalColor(wire: 0x02ff_8001), .rgb(0xff, 0x80, 0x01))
        XCTAssertNil(TerminalColor(wire: 0x0300_0000))
        XCTAssertNil(TerminalColor(wire: 0xff00_0000))
    }

    func testRunsDecodeAttributesAndRejectInvalidLayouts() throws {
        let runs = try TerminalExtDecoder.runs([
            run(0, 3, fg: 2, attrs: 1 | 4), run(3, 2, fg: 0x0200_ff00, bg: 0x0100_00f0, attrs: 255)
        ])
        XCTAssertEqual(runs.count, 2)
        XCTAssertEqual(runs[0].foreground, .ansi(1))
        XCTAssertEqual(runs[0].attributes, [.bold, .underline])
        XCTAssertEqual(runs[1].foreground, .rgb(0, 0xff, 0))
        XCTAssertEqual(runs[1].background, .indexed(240))
        // Unknown bits (italic/hidden in other drafts) are never rendered.
        XCTAssertEqual(runs[1].attributes, .rendered)
        XCTAssertTrue(try TerminalExtDecoder.runs(NSNull()).isEmpty)

        XCTAssertThrowsError(try TerminalExtDecoder.runs([run(0, 4), run(3, 2)]), "overlap")
        XCTAssertThrowsError(try TerminalExtDecoder.runs([run(4, 2), run(0, 2)]), "unsorted")
        XCTAssertThrowsError(try TerminalExtDecoder.runs([run(0, 0)]), "empty run")
        XCTAssertThrowsError(try TerminalExtDecoder.runs([run(399, 2)]), "past 400 cells")
        XCTAssertThrowsError(try TerminalExtDecoder.runs([run(0, 1, fg: 99)]), "bad color")
        XCTAssertThrowsError(try TerminalExtDecoder.runs([run(0, 1, attrs: 256)]), "bad attrs")
        XCTAssertThrowsError(try TerminalExtDecoder.runs((0..<129).map { run($0, 1) }), "too many runs")
        XCTAssertThrowsError(try TerminalExtDecoder.runs([["start": true, "len": 1, "fg": 0, "bg": 0, "attrs": 0]]))
    }

    // MARK: Style merge

    func testStyleAppliesOnlyToMatchingRevisionAndPatchResetsDirtyRows() throws {
        var screen = TerminalScreen()
        try screen.apply(patch: fullPatch(rev: "5", rows: ["error: boom", "ok"]))
        XCTAssertEqual(screen.styles, [[], []])
        XCTAssertFalse(screen.supportsTerminalExt)

        let stale = try TerminalExtDecoder.decodeStyle(style(rev: "4", rows: [["row": 0, "runs": [run(0, 5, fg: 2)]]]))
        XCTAssertFalse(screen.apply(style: stale))
        XCTAssertTrue(screen.supportsTerminalExt)
        XCTAssertEqual(screen.styles[0], [])

        let current = try TerminalExtDecoder.decodeStyle(style(rev: "5", rows: [
            ["row": 0, "runs": [run(0, 5, fg: 2, attrs: 1)]], ["row": 7, "runs": [run(0, 1)]]
        ]))
        XCTAssertTrue(screen.apply(style: current))
        XCTAssertEqual(screen.styles[0].first?.foreground, .ansi(1))
        XCTAssertEqual(screen.styles[0].first?.attributes, .bold)
        XCTAssertEqual(screen.lines, ["error: boom", "ok"], "style never changes text")

        // A delta touching row 1 keeps row 0's style; touching row 0 resets it.
        var delta = fullPatch(rev: "6", rows: ["", ""])
        delta["base_rev"] = "5"
        delta["dirty_rows"] = [["row": 1, "text": "ok!"]]
        try screen.apply(patch: delta)
        XCTAssertEqual(screen.styles[0].count, 1)
        delta["rev"] = "7"
        delta["base_rev"] = "6"
        delta["dirty_rows"] = [["row": 0, "text": "fixed"]]
        try screen.apply(patch: delta)
        XCTAssertEqual(screen.styles[0], [])
    }

    func testStyleValidationRejectsMalformedParts() {
        XCTAssertThrowsError(try TerminalExtDecoder.decodeStyle(style(rev: "1", rows: [], part: 1, total: 1)))
        XCTAssertThrowsError(try TerminalExtDecoder.decodeStyle(style(rev: "1", rows: [], total: 65)))
        XCTAssertThrowsError(try TerminalExtDecoder.decodeStyle(style(rev: "1", rows: [], part: 1, total: 2) .merging(
            ["scrolled": [line(1, "x")]]) { $1 }), "scrolled only in part 0")
        XCTAssertThrowsError(try TerminalExtDecoder.decodeStyle(style(rev: "1", rows: [
            ["row": 0, "runs": []], ["row": 0, "runs": []]
        ])), "duplicate row")
        XCTAssertThrowsError(try TerminalExtDecoder.decodeStyle(style(rev: "1", rows: [["row": 200, "runs": []]])))
        XCTAssertThrowsError(try TerminalExtDecoder.decodeStyle(style(rev: "x", rows: [])))
        XCTAssertThrowsError(try TerminalExtDecoder.lines([line(1, String(repeating: "a", count: 1601))]))
        XCTAssertThrowsError(try TerminalExtDecoder.lines([line(2, "b"), line(1, "a")]), "seq must increase")
    }

    func testLiveSessionRoutesTerminalBodiesWithoutCorruptingText() throws {
        var session = LiveSession(id: "pty", epoch: 3)
        let patch = SessionEnvelope(id: "pty", epoch: 3, sequence: 1,
                                    body: ["Event": ["Output": ["TerminalPatch": fullPatch(rev: "9", rows: ["$ ls"])]]])
        XCTAssertNil(try session.apply(patch))
        let styled = SessionEnvelope(id: "pty", epoch: 3, sequence: 2, body: ["Terminal": ["Style": style(
            rev: "9", rows: [["row": 0, "runs": [run(0, 1, fg: 0x0100_0002)]]],
            scrolled: [line(40, "older", runs: [run(0, 5, fg: 4)])]
        )]])
        XCTAssertNil(try session.apply(styled))
        XCTAssertEqual(session.screen.styles[0].first?.foreground, .ansi(2))
        XCTAssertEqual(session.screen.history.lines.map(\.text), ["older"])
        // Malformed styling is ignored; no snapshot request, text intact.
        let broken = SessionEnvelope(id: "pty", epoch: 3, sequence: 3, body: ["Terminal": ["Style": ["rev": "9"]]])
        XCTAssertNil(try session.apply(broken))
        XCTAssertFalse(session.awaitingSnapshot)
        XCTAssertEqual(session.screen.lines, ["$ ls"])
        let page = SessionEnvelope(id: "pty", epoch: 3, sequence: 4, body: ["Terminal": ["ScrollbackPage": [
            "before_seq": "40", "has_more": false, "lines": [line(38, "a"), line(39, "b")]
        ]]])
        XCTAssertNil(try session.apply(page))
        XCTAssertEqual(session.screen.history.lines.map(\.seq), [38, 39, 40])
        XCTAssertTrue(session.screen.history.exhausted)
    }

    // MARK: Scrollback

    func testScrollbackPagesMergeInBothSchemaForms() throws {
        var history = TerminalHistory()
        let scrolled = try TerminalExtDecoder.lines([line(10, "j"), line(11, "k"), line(12, "l")])
        history.append(contentsOf: scrolled)
        XCTAssertEqual(history.oldestSeq, 10)
        XCTAssertTrue(history.hasMoreOlder)
        XCTAssertTrue(history.canPageOlder)

        // Architecture-doc form: {first_seq, lines:[{text, runs}]}.
        let docPage = try TerminalExtDecoder.decodePage([
            "first_seq": "7", "end_seq": "13", "lines": [["text": "g", "runs": []], ["text": "h"], ["text": "i"]]
        ])
        XCTAssertEqual(docPage.lines.map(\.seq), [7, 8, 9])
        XCTAssertTrue(docPage.hasMore)
        history.merge(docPage)
        XCTAssertEqual(history.lines.map(\.text), ["g", "h", "i", "j", "k", "l"])

        let lockedPage = try TerminalExtDecoder.decodePage([
            "before_seq": "7", "has_more": false, "lines": [line(5, "e"), line(6, "f")]
        ])
        history.merge(lockedPage)
        XCTAssertEqual(history.oldestSeq, 5)
        XCTAssertFalse(history.canPageOlder)
        XCTAssertTrue(history.exhausted)

        // Duplicates and older-than-newest appends are ignored.
        history.append(TerminalStyledLine(seq: 11, text: "dup", runs: []))
        XCTAssertEqual(history.count, 8)
    }

    func testHistoryRingIsBoundedByLinesAndBytes() {
        var history = TerminalHistory()
        for seq in 0..<600 {
            history.append(TerminalStyledLine(seq: UInt64(seq), text: "line \(seq)", runs: []))
        }
        XCTAssertEqual(history.count, TerminalHistory.maxLines)
        XCTAssertEqual(history.oldestSeq, 100)
        XCTAssertEqual(history.newestSeq, 599)
        XCTAssertEqual(history[0].text, "line 100")
        XCTAssertTrue(history.hasMoreOlder)

        var heavy = TerminalHistory()
        let runs = (0..<128).map {
            TerminalRun(start: $0 * 3, length: 1, foreground: .ansi(1), background: .default, attributes: [])
        }
        for seq in 0..<500 {
            heavy.append(TerminalStyledLine(seq: UInt64(seq), text: String(repeating: "x", count: 1600), runs: runs))
        }
        XCTAssertLessThanOrEqual(heavy.byteCount, TerminalHistory.maxBytes)
        XCTAssertLessThan(heavy.count, 500)
        XCTAssertEqual(heavy.newestSeq, 499)
    }

    func testSequenceGapRestartsRingSoHistoryStaysContiguous() {
        var history = TerminalHistory()
        history.append(contentsOf: (0..<5).map { TerminalStyledLine(seq: $0, text: "\($0)", runs: []) })
        XCTAssertFalse(history.hasMoreOlder)
        history.append(TerminalStyledLine(seq: 9, text: "9", runs: []))
        XCTAssertEqual(history.lines.map(\.seq), [9])
        XCTAssertTrue(history.hasMoreOlder)
        XCTAssertEqual(history.oldestSeq, 9)
    }

    // MARK: Sanitization

    func testSanitizerNeutralizesBidiAndControlsWithoutShiftingCells() {
        let hostile = "a\u{202E}b\u{2066}c\u{1b}d\u{9b}e\u{200F}f\u{061C}g\u{7f}h\u{0}i"
        let clean = TerminalSanitizer.clean(hostile)
        XCTAssertEqual(clean.unicodeScalars.count, hostile.unicodeScalars.count)
        XCTAssertFalse(clean.unicodeScalars.contains(where: TerminalSanitizer.isUnsafe))
        XCTAssertEqual(clean, "a\u{FFFD}b\u{FFFD}c\u{FFFD}d\u{FFFD}e\u{FFFD}f\u{FFFD}g\u{FFFD}h\u{FFFD}i")
        XCTAssertEqual(TerminalSanitizer.clean("café ✓ 漢字"), "café ✓ 漢字")
        for value: UInt32 in [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
                              0x061c, 0x200e, 0x200f, 0x00, 0x1f, 0x7f, 0x80, 0x9f] {
            XCTAssertTrue(TerminalSanitizer.isUnsafe(Unicode.Scalar(value)!), String(value, radix: 16))
        }
    }

    func testPlainTextAndScrollbackAreSanitized() throws {
        var screen = TerminalScreen()
        try screen.apply(patch: fullPatch(rev: "1", rows: ["ok \u{202E}txt.exe"]))
        XCTAssertEqual(screen.lines, ["ok \u{FFFD}txt.exe"])
        let lines = try TerminalExtDecoder.lines([line(1, "x\u{2067}y")])
        XCTAssertEqual(lines.first?.text, "x\u{FFFD}y")
    }

    func testPtyChunkIsPlainTerminalTextNeverMarkdown() throws {
        let raw = "\u{1b}[31m**red**\u{1b}[0m \u{1b}]52;c;ZXZpbA==\u{07}[link](x) \u{1b}]8;;https://x\u{1b}\\ok\u{202E}\n"
        XCTAssertEqual(LiveSession.plainTerminalText(Array(raw.utf8)), "**red** [link](x) ok\n")
        var session = LiveSession(id: "s", epoch: 1)
        let chunk = SessionEnvelope(id: "s", epoch: 1, sequence: 1, body: ["Event": ["Output": ["PtyChunk": Array(raw.utf8)]]])
        XCTAssertNil(try session.apply(chunk))
        XCTAssertEqual(session.output.first?.kind, .terminal)
        XCTAssertEqual(session.output.first?.text, "**red** [link](x) ok\n")
    }

    // MARK: Cell map

    func testCellMapSplitsAtRunsAndKeepsGraphemesWhole() {
        let red = TerminalRun(start: 1, length: 2, foreground: .ansi(1), background: .default, attributes: [])
        let segments = TerminalCellMap.segments(text: "abcd", runs: [red])
        XCTAssertEqual(segments.map(\.text), ["a", "bc", "d"])
        XCTAssertEqual(segments[1].run, red)
        XCTAssertNil(segments[0].run)

        // "e" + combining acute is one grapheme spanning cells 0–1.
        let combining = TerminalCellMap.segments(text: "e\u{301}x", runs: [], cursorCell: 1)
        XCTAssertEqual(combining.map(\.text), ["e\u{301}", "x"])
        XCTAssertTrue(combining[0].isCursor)

        // Cursor and full-width backgrounds past the text pad with spaces.
        let bar = TerminalRun(start: 0, length: 6, foreground: .default, background: .ansi(4), attributes: [])
        let padded = TerminalCellMap.segments(text: "ab", runs: [bar])
        XCTAssertEqual(padded.map(\.text).joined(), "ab    ")
        let cursor = TerminalCellMap.segments(text: "ab", runs: [], cursorCell: 4)
        XCTAssertEqual(cursor.map(\.text), ["ab  ", " "])
        XCTAssertTrue(cursor[1].isCursor)
        XCTAssertTrue(TerminalCellMap.segments(text: "", runs: []).isEmpty)
    }

    // MARK: Rust FFI tag 8 & Spawn wire round-trip

    func testTerminalExtAndSpawnRoundTripThroughRustFFI() throws {
        // Style (tag 8)
        let styleBody: WireObject = ["Terminal": ["Style": style(
            rev: "9",
            rows: [["row": 0, "runs": [run(0, 4, fg: 0x02ff_8001, bg: 0x0100_0005, attrs: 5)]]],
            scrolled: [line(40, "older", runs: [run(0, 5, fg: 4)])]
        )]]
        let styleFrame = try SessionEnvelope(id: "pty", epoch: 3, sequence: 1, body: styleBody).encode()
        XCTAssertEqual(styleFrame[2], 8)
        XCTAssertEqual(styleFrame[3], 0)
        let decodedStyleEnv = try XCTUnwrap(try SessionEnvelope.decode(styleFrame))
        let decodedStyle = try TerminalExtDecoder.decodeStyle(
            XCTUnwrap(((decodedStyleEnv.body as? WireObject)?["Terminal"] as? WireObject)?["Style"] as? WireObject)
        )
        XCTAssertEqual(decodedStyle.rev, 9)
        XCTAssertEqual(decodedStyle.rows.first?.row, 0)
        XCTAssertEqual(decodedStyle.rows.first?.runs.first?.foreground, .rgb(0xff, 0x80, 0x01))
        XCTAssertEqual(decodedStyle.scrolled.first?.seq, 40)

        // ScrollbackPage (tag 8)
        let pageBody: WireObject = ["Terminal": ["ScrollbackPage": [
            "before_seq": "40", "has_more": true, "lines": [line(38, "a"), line(39, "b")]
        ] as WireObject]]
        let pageFrame = try SessionEnvelope(id: "pty", epoch: 3, sequence: 2, body: pageBody).encode()
        XCTAssertEqual(pageFrame[2], 8)
        let decodedPageEnv = try XCTUnwrap(try SessionEnvelope.decode(pageFrame))
        let decodedPage = try TerminalExtDecoder.decodePage(
            XCTUnwrap(((decodedPageEnv.body as? WireObject)?["Terminal"] as? WireObject)?["ScrollbackPage"] as? WireObject)
        )
        XCTAssertEqual(decodedPage.lines.map(\.seq), [38, 39])
        XCTAssertTrue(decodedPage.hasMore)

        // RequestScrollback (tag 8) with both null and decimal before_seq
        for before: Any in [NSNull(), "42"] {
            let reqBody: WireObject = ["Terminal": ["RequestScrollback": [
                "command_id": SessionEnvelope.randomID(), "before_seq": before, "limit": 100
            ] as WireObject]]
            let reqFrame = try SessionEnvelope(id: "pty", epoch: 3, sequence: 3, body: reqBody).encode()
            XCTAssertEqual(reqFrame[2], 8)
            let decodedReq = try XCTUnwrap(try SessionEnvelope.decode(reqFrame))
            let reqObj = try XCTUnwrap(((decodedReq.body as? WireObject)?["Terminal"] as? WireObject)?["RequestScrollback"] as? WireObject)
            XCTAssertEqual((reqObj["limit"] as? NSNumber)?.intValue, 100)
        }

        // ControlCmd::Spawn on reserved edith-host channel
        let spawn = SpawnOperation(agentID: "claude", cwd: "/Users/test/repo", repoID: "0123456789abcdef")
        let spawnFrame = try SessionEnvelope(id: HostEvents.sessionID, epoch: 1, sequence: 4, body: spawn.wireBody).encode()
        XCTAssertEqual(spawnFrame[2], 2)
        let decodedSpawn = try XCTUnwrap(try SessionEnvelope.decode(spawnFrame))
        XCTAssertEqual(decodedSpawn.id, HostEvents.sessionID)

        // Two-part multipart Style round-trip through Rust FFI: Rust emits `"scrolled": []` on part 1.
        let part0Body: WireObject = ["Terminal": ["Style": style(
            rev: "11",
            rows: [["row": 0, "runs": [run(0, 3, fg: 2)]]],
            scrolled: [line(50, "hist")],
            part: 0,
            total: 2
        )]]
        let part1Body: WireObject = ["Terminal": ["Style": style(
            rev: "11",
            rows: [["row": 1, "runs": [run(0, 4, fg: 3)]]],
            scrolled: [],
            part: 1,
            total: 2
        )]]
        let part0Frame = try SessionEnvelope(id: "pty", epoch: 3, sequence: 5, body: part0Body).encode()
        let part1Frame = try SessionEnvelope(id: "pty", epoch: 3, sequence: 6, body: part1Body).encode()
        let decodedPart0 = try TerminalExtDecoder.decodeStyle(
            XCTUnwrap(((try XCTUnwrap(try SessionEnvelope.decode(part0Frame)).body as? WireObject)?["Terminal"] as? WireObject)?["Style"] as? WireObject)
        )
        let decodedPart1 = try TerminalExtDecoder.decodeStyle(
            XCTUnwrap(((try XCTUnwrap(try SessionEnvelope.decode(part1Frame)).body as? WireObject)?["Terminal"] as? WireObject)?["Style"] as? WireObject)
        )
        XCTAssertEqual(decodedPart0.part, 0)
        XCTAssertEqual(decodedPart0.scrolled.map(\.seq), [50])
        XCTAssertEqual(decodedPart1.part, 1)
        XCTAssertTrue(decodedPart1.scrolled.isEmpty)
        XCTAssertEqual(decodedPart1.rows.first?.row, 1)
        XCTAssertEqual(decodedPart1.rows.first?.runs.first?.foreground, .ansi(2))
    }

    func testSanitizerMatchesRustSpoofingSetAndDropsUnknownControlRecords() throws {
        for value: UInt32 in [0x200b, 0x200c, 0x200d, 0x2028, 0x2029, 0xfeff, 0xe0000, 0xe0041, 0xe007f] {
            let scalar = try XCTUnwrap(Unicode.Scalar(value))
            XCTAssertTrue(TerminalSanitizer.isUnsafe(scalar), String(value, radix: 16))
        }
        XCTAssertThrowsError(try PTYInputEncoder.submission("hi\u{2028}ls")) { error in
            XCTAssertEqual(error as? PTYInputEncoder.InputError, .disallowedCharacters)
        }
        XCTAssertThrowsError(try PTYInputEncoder.submission("hi\u{2029}ls")) { error in
            XCTAssertEqual(error as? PTYInputEncoder.InputError, .disallowedCharacters)
        }

        // Unknown / malformed single-\u{1e} control records never leak into transcript.
        var session = LiveSession(id: "s1", epoch: 1)
        let unknown = SessionEnvelope(id: "s1", epoch: 1, sequence: 1,
                                      body: ["Event": ["Output": ["Text": "\u{1e}edith-future:{\"x\":1}"]]])
        let malformed = SessionEnvelope(id: "s1", epoch: 1, sequence: 2,
                                        body: ["Event": ["Output": ["Text": "\u{1e}edith-session:{bad-json"]]])
        let escaped = SessionEnvelope(id: "s1", epoch: 1, sequence: 3,
                                      body: ["Event": ["Output": ["Text": "\u{1e}\u{1e}literal"]]])
        XCTAssertNil(try session.apply(unknown))
        XCTAssertNil(try session.apply(malformed))
        XCTAssertNil(try session.apply(escaped))
        XCTAssertEqual(session.output.map(\.text), ["\u{1e}literal"])
    }
}
