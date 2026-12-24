import Foundation

/// One authenticated session epoch. A missing base revision requires a fresh
/// snapshot. Neither failed deltas nor partial snapshots change visible rows.
/// Plain-text validation is unchanged; colors arrive separately as
/// `TerminalExt::Style` runs for the matching revision and are best-effort.
struct TerminalScreen {
    private(set) var lines: [String] = []
    /// Style runs per visible row, reset whenever the row's text changes.
    private(set) var styles: [[TerminalRun]] = []
    private(set) var cols = 0
    private(set) var cursorRow = 0
    private(set) var cursorCol = 0
    private(set) var revision: UInt64?
    /// The host has proven it speaks msg_type 8 by sending a Style frame.
    private(set) var supportsTerminalExt = false
    private(set) var history = TerminalHistory()
    private var pending: [UInt64: Pending] = [:]

    var rows: Int { lines.count }

    private struct Pending {
        let rev: UInt64
        let total: Int
        var parts: [Int: Data] = [:]
        var size = 0
    }

    init() {}

    mutating func discardPartialSnapshots() { pending.removeAll() }

    /// Applies a Style part. Scrolled lines always join history (they are keyed
    /// by seq); row runs apply only to the exact revision they overlay.
    @discardableResult
    mutating func apply(style: TerminalStylePart) -> Bool {
        supportsTerminalExt = true
        if !style.scrolled.isEmpty { history.append(contentsOf: style.scrolled) }
        guard let revision, style.rev == revision else { return false }
        for (row, runs) in style.rows where styles.indices.contains(row) {
            styles[row] = runs
        }
        return true
    }

    mutating func merge(page: TerminalScrollbackPage) {
        supportsTerminalExt = true
        history.merge(page)
    }

    mutating func apply(patch: [String: Any]) throws {
        let rev = try decimal(patch["rev"])
        if let revision, rev <= revision { return }
        guard let dirty = patch["dirty_rows"] as? [[String: Any]], dirty.count <= 200 else {
            throw ScreenError.invalid
        }
        let base = patch["base_rev"]
        let delta = base != nil && !(base is NSNull)
        if delta, try decimal(base) != revision { throw ScreenError.gap }
        let changes = try dirty.map { row -> (Int, String) in
            guard let text = row["text"] as? String else { throw ScreenError.invalid }
            return (try integer(row["row"]), text)
        }
        try install(rev: rev, delta: delta, cols: integer(patch["cols"]), rows: integer(patch["rows"]),
                    cursorRow: integer(patch["cursor_row"]), cursorCol: integer(patch["cursor_col"]),
                    changes: changes)
    }

    private mutating func install(
        rev: UInt64, delta: Bool, cols: Int, rows: Int, cursorRow: Int, cursorCol: Int,
        changes: [(Int, String)]
    ) throws {
        guard (1...400).contains(cols), (1...200).contains(rows), changes.count <= rows,
              (0..<rows).contains(cursorRow), (0..<cols).contains(cursorCol) else { throw ScreenError.invalid }
        if delta, cols != self.cols || rows != lines.count { throw ScreenError.gap }
        var updated = delta ? lines : Array(repeating: "", count: rows)
        var updatedStyles = delta ? styles : Array(repeating: [], count: rows)
        var seen = Set<Int>()
        for (row, text) in changes {
            guard updated.indices.contains(row), seen.insert(row).inserted, text.utf8.count <= 4 * cols else {
                throw ScreenError.invalid
            }
            // Same scalar count, so style offsets still line up.
            updated[row] = TerminalSanitizer.clean(text)
            updatedStyles[row] = []
        }
        lines = updated
        styles = updatedStyles
        self.cols = cols
        self.cursorRow = cursorRow
        self.cursorCol = cursorCol
        revision = rev
        pending = pending.filter { $0.value.rev > rev }
    }

    // Match edith-proto's zero-based parts. Four concurrent snapshots, each
    // bounded above a full 400 × 200 grid of four-byte Unicode scalars.
    mutating func append(chunk: [String: Any]) throws {
        let id = try decimal(chunk["snapshot_id"])
        let rev = try decimal(chunk["rev"])
        if let revision, rev <= revision { return }
        let part = try integer(chunk["part"])
        let total = try integer(chunk["total"])
        guard (1...1024).contains(total), (0..<total).contains(part),
              let raw = chunk["data"] as? [NSNumber], (1...48 * 1024).contains(raw.count) else {
            throw ScreenError.invalid
        }
        let data = try Data(raw.map { byte in
            guard CFGetTypeID(byte) != CFBooleanGetTypeID(), let value = UInt8(exactly: byte) else {
                throw ScreenError.invalid
            }
            return value
        })
        if let existing = pending[id] {
            guard existing.rev == rev, existing.total == total else { throw ScreenError.conflict }
            if let previous = existing.parts[part] {
                guard previous == data else { throw ScreenError.conflict }
                return
            }
        } else {
            guard pending.count < 4 else {
                pending.removeAll() // Leave room for the requested replacement.
                throw ScreenError.capacity
            }
            pending[id] = Pending(rev: rev, total: total)
        }
        guard let size = pending[id]?.size, size + data.count <= 512 * 1024 else {
            pending[id] = nil
            throw ScreenError.capacity
        }
        pending[id]?.parts[part] = data
        pending[id]?.size += data.count
        guard pending[id]?.parts.count == total, let complete = pending.removeValue(forKey: id) else { return }

        var bytes = Data(capacity: complete.size)
        for index in 0..<total {
            guard let part = complete.parts[index] else { throw ScreenError.invalid }
            bytes.append(part)
        }
        var input = SnapshotReader(bytes: bytes)
        guard try input.varint() == rev, input.bytes.popFirst() == 0 else { throw ScreenError.invalid }
        let cols = try input.u16(), rows = try input.u16()
        let row = try input.u16(), col = try input.u16()
        let count = try input.varint()
        guard count <= 200 else { throw ScreenError.invalid }
        let dirty = try (0..<count).map { _ in (try input.u16(), try input.text()) }
        guard input.bytes.isEmpty else { throw ScreenError.invalid }
        try install(rev: rev, delta: false, cols: cols, rows: rows, cursorRow: row, cursorCol: col, changes: dirty)
    }
}

private enum ScreenError: Error { case invalid, gap, conflict, capacity }

private func decimal(_ value: Any?) throws -> UInt64 {
    if let text = value as? String, let result = UInt64(text) { return result }
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          let result = UInt64(number.stringValue) else { throw ScreenError.invalid }
    return result
}

private func integer(_ value: Any?) throws -> Int {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          let result = UInt16(exactly: number) else { throw ScreenError.invalid }
    return Int(result)
}

// The FFI decodes the envelope, but the reassembled payload is a standalone
// postcard TerminalPatch. It has unsigned varints and a one-byte None base.
private struct SnapshotReader {
    var bytes: Data

    mutating func varint(bits: Int = 64) throws -> UInt64 {
        var result: UInt64 = 0
        for shift in stride(from: 0, to: bits, by: 7) {
            guard let byte = bytes.popFirst() else { throw ScreenError.invalid }
            let payload = UInt64(byte & 0x7f)
            guard payload >> (bits - shift) == 0 else { throw ScreenError.invalid }
            result |= payload << shift
            if byte & 0x80 == 0 { return result }
        }
        throw ScreenError.invalid
    }

    mutating func u16() throws -> Int { Int(try varint(bits: 16)) }

    mutating func text() throws -> String {
        let length = try varint()
        guard length <= 1600, length <= bytes.count,
              let text = String(bytes: bytes.prefix(Int(length)), encoding: .utf8) else { throw ScreenError.invalid }
        bytes.removeFirst(Int(length))
        return text
    }
}
