import Foundation

/// A styled, cursor-aware slice of one terminal row, split only at grapheme
/// boundaries. Cells are Unicode-scalar offsets, matching the host grid.
struct TerminalSegment: Hashable, Sendable {
    let text: String
    let run: TerminalRun?
    let isCursor: Bool
}

enum TerminalCellMap {
    /// Splits `text` into segments with uniform style and cursor state.
    /// Pads with spaces when a run (full-width background) or the cursor
    /// extends past the text. A cursor on any scalar of a grapheme marks the
    /// whole grapheme, so combining marks and joined emoji are never sliced.
    static func segments(text: String, runs: [TerminalRun], cursorCell: Int? = nil) -> [TerminalSegment] {
        var graphemes: [(text: String, start: Int, cells: Int)] = []
        var cell = 0
        for character in text {
            let cells = character.unicodeScalars.count
            graphemes.append((String(character), cell, cells))
            cell += cells
        }
        let wanted = max(runs.last?.end ?? 0, (cursorCell ?? -1) + 1)
        while cell < wanted {
            graphemes.append((" ", cell, 1))
            cell += 1
        }

        var segments: [TerminalSegment] = []
        var buffer = ""
        var currentRun: TerminalRun?
        var currentCursor = false
        var runIndex = 0
        var started = false
        for grapheme in graphemes {
            while runIndex < runs.count && runs[runIndex].end <= grapheme.start { runIndex += 1 }
            let run: TerminalRun? = runIndex < runs.count && runs[runIndex].start <= grapheme.start
                && !runs[runIndex].isDefault ? runs[runIndex] : nil
            let cursor = cursorCell.map { $0 >= grapheme.start && $0 < grapheme.start + grapheme.cells } ?? false
            if started && (run != currentRun || cursor != currentCursor) {
                segments.append(TerminalSegment(text: buffer, run: currentRun, isCursor: currentCursor))
                buffer = ""
            }
            started = true
            currentRun = run
            currentCursor = cursor
            buffer += grapheme.text
        }
        if started {
            segments.append(TerminalSegment(text: buffer, run: currentRun, isCursor: currentCursor))
        }
        return segments
    }

    /// Number of cells (Unicode scalars) in a row.
    static func cellCount(_ text: String) -> Int { text.unicodeScalars.count }
}
