import Foundation

/// Bounded, contiguous scrollback keyed by the host's monotonic sequence.
/// Appends and prepends are O(1) on a fixed ring; eviction drops the oldest.
struct TerminalHistory {
    static let maxLines = 500
    static let maxBytes = 1 << 20

    private var storage: [TerminalStyledLine?] = []
    private var head = 0
    private(set) var count = 0
    private(set) var byteCount = 0
    /// The host may hold older lines than the oldest one kept here.
    private(set) var hasMoreOlder = false
    /// A page reported that nothing older exists.
    private(set) var exhausted = false
    /// Changes whenever the visible content changes, for cheap UI diffing.
    private(set) var version: UInt64 = 0
    /// Increments only when a `ScrollbackPage` response is merged, never on live output.
    private(set) var scrollbackResponseCount: UInt64 = 0

    var isEmpty: Bool { count == 0 }
    var oldestSeq: UInt64? { count == 0 ? nil : self[0].seq }
    var newestSeq: UInt64? { count == 0 ? nil : self[count - 1].seq }
    var isFull: Bool { count >= Self.maxLines }

    subscript(index: Int) -> TerminalStyledLine {
        precondition(index >= 0 && index < count)
        return storage[(head + index) % Self.maxLines]!
    }

    var lines: [TerminalStyledLine] { (0..<count).map { self[$0] } }

    /// Whether a `RequestScrollback` for older lines could add anything.
    var canPageOlder: Bool { !exhausted && !isFull && (isEmpty || hasMoreOlder) }

    mutating func removeAll() {
        storage = []
        head = 0
        count = 0
        byteCount = 0
        hasMoreOlder = false
        exhausted = false
        version &+= 1
    }

    private mutating func allocate() {
        if storage.isEmpty { storage = Array(repeating: nil, count: Self.maxLines) }
    }

    /// Appends newer lines. A sequence gap restarts the ring so it stays
    /// contiguous; the missing lines remain available by paging older.
    mutating func append(contentsOf lines: [TerminalStyledLine]) {
        for line in lines { append(line) }
    }

    mutating func append(_ line: TerminalStyledLine) {
        if let newest = newestSeq {
            if line.seq <= newest { return }
            if line.seq != newest &+ 1 {
                removeAll()
                hasMoreOlder = true
            }
        } else if line.seq > 0, count == 0, !exhausted {
            hasMoreOlder = true
        }
        allocate()
        let cost = line.byteCost
        guard cost <= Self.maxBytes else { return }
        while count > 0 && (count >= Self.maxLines || byteCount + cost > Self.maxBytes) {
            dropOldest()
        }
        storage[(head + count) % Self.maxLines] = line
        count += 1
        byteCount += cost
        version &+= 1
    }

    private mutating func dropOldest() {
        guard count > 0, let line = storage[head] else { return }
        storage[head] = nil
        head = (head + 1) % Self.maxLines
        count -= 1
        byteCount -= line.byteCost
        hasMoreOlder = true
        exhausted = false
    }

    /// Merges a page of older lines returned for `RequestScrollback`.
    mutating func merge(_ page: TerminalScrollbackPage) {
        scrollbackResponseCount &+= 1
        guard !page.lines.isEmpty else {
            exhausted = !page.hasMore
            hasMoreOlder = page.hasMore
            version &+= 1
            return
        }
        if isEmpty {
            append(contentsOf: page.lines)
            hasMoreOlder = page.hasMore
            exhausted = !page.hasMore
            return
        }
        guard let oldest = oldestSeq else { return }
        allocate()
        var prepended = false
        var complete = true
        for line in page.lines.reversed() where line.seq < oldest {
            guard let current = oldestSeq, line.seq == current &- 1 else { complete = false; break }
            let cost = line.byteCost
            guard count < Self.maxLines, byteCount + cost <= Self.maxBytes else { complete = false; break }
            head = (head - 1 + Self.maxLines) % Self.maxLines
            storage[head] = line
            count += 1
            byteCount += cost
            prepended = true
        }
        if complete {
            hasMoreOlder = page.hasMore || (oldestSeq ?? 0) > (page.lines.first?.seq ?? 0)
            exhausted = !hasMoreOlder
        }
        if prepended || complete { version &+= 1 }
    }
}
