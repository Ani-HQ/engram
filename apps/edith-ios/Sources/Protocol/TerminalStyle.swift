import Foundation

// Structured terminal styling (`MessageBody::Terminal(TerminalExt)`, msg_type 8).
// Text never carries escape bytes. Colors and attributes arrive as separate runs
// keyed by Unicode-scalar (cell) offsets, so the phone never parses VT input.

struct TerminalAttributes: OptionSet, Hashable, Sendable {
    let rawValue: UInt8

    static let bold = TerminalAttributes(rawValue: 1)
    static let dim = TerminalAttributes(rawValue: 2)
    static let underline = TerminalAttributes(rawValue: 4)
    static let inverse = TerminalAttributes(rawValue: 8)
    static let strikethrough = TerminalAttributes(rawValue: 16)

    /// Bits the phone renders. Italic is never rendered (design system rule 5).
    static let rendered: TerminalAttributes = [.bold, .dim, .underline, .inverse, .strikethrough]
}

enum TerminalColor: Hashable, Sendable {
    case `default`
    /// ANSI 0...15, resolved through the adaptive WCAG palette.
    case ansi(UInt8)
    /// xterm 16...255 (cube and grayscale ramp).
    case indexed(UInt8)
    case rgb(UInt8, UInt8, UInt8)

    /// `0` default, `1...16` ANSI index + 1, `0x01000000 | idx` indexed,
    /// `0x02000000 | rrggbb` truecolor. Anything else is invalid.
    init?(wire: UInt32) {
        switch wire >> 24 {
        case 0:
            if wire == 0 { self = .default }
            else if wire <= 16 { self = .ansi(UInt8(wire - 1)) }
            else { return nil }
        case 1:
            guard wire & 0x00ff_ff00 == 0 else { return nil }
            let index = UInt8(wire & 0xff)
            self = index < 16 ? .ansi(index) : .indexed(index)
        case 2:
            self = .rgb(UInt8((wire >> 16) & 0xff), UInt8((wire >> 8) & 0xff), UInt8(wire & 0xff))
        default:
            return nil
        }
    }
}

struct TerminalRun: Hashable, Sendable {
    let start: Int
    let length: Int
    let foreground: TerminalColor
    let background: TerminalColor
    let attributes: TerminalAttributes

    var end: Int { start + length }
    var isDefault: Bool { foreground == .default && background == .default && attributes.isEmpty }
}

/// One line of history, keyed by the host's monotonic scrollback sequence.
struct TerminalStyledLine: Hashable, Sendable {
    let seq: UInt64
    let text: String
    let runs: [TerminalRun]

    var byteCost: Int { text.utf8.count + runs.count * 24 + 48 }
}

struct TerminalStylePart: Sendable {
    let rev: UInt64
    let part: Int
    let total: Int
    let rows: [(row: Int, runs: [TerminalRun])]
    let scrolled: [TerminalStyledLine]
}

struct TerminalScrollbackPage: Sendable {
    let lines: [TerminalStyledLine]
    let hasMore: Bool
}

enum TerminalExtEvent: Sendable {
    case style(TerminalStylePart)
    case scrollbackPage(TerminalScrollbackPage)
}

enum TerminalExtError: Error { case invalid }

enum TerminalExtDecoder {
    static let maxRunsPerRow = 128
    static let maxRows = 200
    static let maxLineBytes = 1600
    static let maxCells = 400

    /// Decodes the inner `{"Style": …}` / `{"ScrollbackPage": …}` object.
    /// Returns nil for controller-only or unknown variants.
    static func decode(_ value: Any?) throws -> TerminalExtEvent? {
        guard let object = value as? WireObject else { throw TerminalExtError.invalid }
        if let style = object["Style"] as? WireObject { return .style(try decodeStyle(style)) }
        if let page = object["ScrollbackPage"] as? WireObject { return .scrollbackPage(try decodePage(page)) }
        return nil
    }

    static func decodeStyle(_ object: WireObject) throws -> TerminalStylePart {
        let rev = try decimal(object["rev"])
        let part = try small(object["part"])
        let total = try small(object["total"])
        guard (1...64).contains(total), part < total,
              let rows = object["rows"] as? [Any], rows.count <= maxRows else { throw TerminalExtError.invalid }
        var seen = Set<Int>()
        let decodedRows = try rows.map { raw -> (row: Int, runs: [TerminalRun]) in
            guard let row = raw as? WireObject else { throw TerminalExtError.invalid }
            let index = try small(row["row"])
            guard index < maxRows, seen.insert(index).inserted else { throw TerminalExtError.invalid }
            return (index, try runs(row["runs"]))
        }
        var scrolled: [TerminalStyledLine] = []
        if let rawScrolled = object["scrolled"], !(rawScrolled is NSNull) {
            scrolled = try lines(rawScrolled)
            guard part == 0 || scrolled.isEmpty else { throw TerminalExtError.invalid }
        }
        return TerminalStylePart(rev: rev, part: part, total: total, rows: decodedRows, scrolled: scrolled)
    }

    static func decodePage(_ object: WireObject) throws -> TerminalScrollbackPage {
        let decoded = try lines(object)
        let hasMore: Bool
        if let flag = object["has_more"] as? Bool {
            hasMore = flag
        } else {
            // Architecture-doc form: more exists if the page does not start at seq 0.
            hasMore = (decoded.first?.seq ?? 0) > 0
        }
        return TerminalScrollbackPage(lines: decoded, hasMore: hasMore)
    }

    /// Accepts the locked form `[{seq, text, runs}]` and the architecture-doc
    /// form `{first_seq, lines: [{text, runs}]}` (seq derived from first_seq).
    static func lines(_ value: Any?) throws -> [TerminalStyledLine] {
        let items: [Any]
        var firstSeq: UInt64?
        if let array = value as? [Any] {
            items = array
        } else if let object = value as? WireObject, let array = object["lines"] as? [Any] {
            items = array
            if object["first_seq"] != nil { firstSeq = try decimal(object["first_seq"]) }
        } else {
            throw TerminalExtError.invalid
        }
        guard items.count <= maxRows else { throw TerminalExtError.invalid }
        var result: [TerminalStyledLine] = []
        result.reserveCapacity(items.count)
        for (offset, raw) in items.enumerated() {
            guard let line = raw as? WireObject, let text = line["text"] as? String,
                  text.utf8.count <= maxLineBytes else { throw TerminalExtError.invalid }
            let seq: UInt64
            if line["seq"] != nil {
                seq = try decimal(line["seq"])
            } else if let firstSeq {
                let (value, overflow) = firstSeq.addingReportingOverflow(UInt64(offset))
                guard !overflow else { throw TerminalExtError.invalid }
                seq = value
            } else {
                throw TerminalExtError.invalid
            }
            if let previous = result.last, seq <= previous.seq { throw TerminalExtError.invalid }
            result.append(TerminalStyledLine(seq: seq, text: TerminalSanitizer.clean(text), runs: try runs(line["runs"])))
        }
        return result
    }

    static func runs(_ value: Any?) throws -> [TerminalRun] {
        if value == nil || value is NSNull { return [] }
        guard let items = value as? [Any], items.count <= maxRunsPerRow else { throw TerminalExtError.invalid }
        var result: [TerminalRun] = []
        result.reserveCapacity(items.count)
        var cursor = 0
        for raw in items {
            guard let run = raw as? WireObject else { throw TerminalExtError.invalid }
            let start = try small(run["start"])
            let length = try small(run["len"])
            guard length >= 1, start >= cursor, start + length <= maxCells,
                  let fg = TerminalColor(wire: try u32(run["fg"])),
                  let bg = TerminalColor(wire: try u32(run["bg"])) else { throw TerminalExtError.invalid }
            let attrs = TerminalAttributes(rawValue: UInt8(truncatingIfNeeded: try small(run["attrs"], max: 255)))
                .intersection(.rendered)
            cursor = start + length
            result.append(TerminalRun(start: start, length: length, foreground: fg, background: bg, attributes: attrs))
        }
        return result
    }

    static func decimal(_ value: Any?) throws -> UInt64 {
        if let text = value as? String, let result = UInt64(text) { return result }
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              let result = UInt64(number.stringValue) else { throw TerminalExtError.invalid }
        return result
    }

    private static func small(_ value: Any?, max: Int = Int(UInt16.max)) throws -> Int {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              let result = Int(exactly: number), (0...max).contains(result) else { throw TerminalExtError.invalid }
        return result
    }

    private static func u32(_ value: Any?) throws -> UInt32 {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              let result = UInt32(exactly: number) else { throw TerminalExtError.invalid }
        return result
    }
}

/// Removes characters that can spoof or control rendering. Each unsafe scalar
/// becomes U+FFFD so cell offsets in style runs stay aligned.
enum TerminalSanitizer {
    static let replacement: Unicode.Scalar = "\u{FFFD}"

    static func isUnsafe(_ scalar: Unicode.Scalar) -> Bool {
        let value = scalar.value
        return value < 0x20 || value == 0x7f || (0x80...0x9f).contains(value)
            || (0x200b...0x200f).contains(value)
            || (0x2028...0x202e).contains(value)
            || (0x2066...0x2069).contains(value)
            || value == 0x061c || value == 0xfeff
            || (0xe0000...0xe007f).contains(value)
    }

    static func clean(_ text: String) -> String {
        guard text.unicodeScalars.contains(where: isUnsafe) else { return text }
        var scalars = String.UnicodeScalarView()
        for scalar in text.unicodeScalars {
            scalars.append(isUnsafe(scalar) ? replacement : scalar)
        }
        return String(scalars)
    }
}
