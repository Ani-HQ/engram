import SwiftUI

// MARK: - Presentation Metadata (optional Jev or heuristic header)

enum MessageLayoutKind: String, Codable, Equatable {
    case statusReport = "status_report"
    case decisionNeeded = "decision_needed"
    case actionChecklist = "action_checklist"
    case codeReview = "code_review"
    case investigation = "investigation"
    case plain = "plain"
}

enum MessagePresentationTone: String, Codable, Equatable {
    case neutral, accent, success, warning, danger

    var statusTone: StatusTone {
        switch self {
        case .neutral: .neutral
        case .accent: .accent
        case .success: .success
        case .warning: .warning
        case .danger: .danger
        }
    }
}

struct MessagePresentation: Codable, Equatable {
    let source: String
    let model: String?
    let layout: MessageLayoutKind
    let label: String
    let tone: MessagePresentationTone
    let needsUserAction: Bool
    let confidence: Double?

    init(
        source: String,
        model: String? = nil,
        layout: MessageLayoutKind,
        label: String,
        tone: MessagePresentationTone,
        needsUserAction: Bool = false,
        confidence: Double? = nil
    ) {
        self.source = source
        self.model = model
        self.layout = layout
        self.label = label
        self.tone = tone
        self.needsUserAction = needsUserAction
        self.confidence = confidence
    }
}

// MARK: - Block AST

enum MarkdownTableAlign: Equatable {
    case left, center, right

    var alignment: Alignment {
        switch self {
        case .left: .leading
        case .center: .center
        case .right: .trailing
        }
    }

    var textAlignment: TextAlignment {
        switch self {
        case .left: .leading
        case .center: .center
        case .right: .trailing
        }
    }
}

enum MarkdownCalloutKind: String, Equatable {
    case note = "NOTE"
    case tip = "TIP"
    case important = "IMPORTANT"
    case warning = "WARNING"
    case caution = "CAUTION"

    var title: String {
        switch self {
        case .note: "Note"
        case .tip: "Tip"
        case .important: "Important"
        case .warning: "Warning"
        case .caution: "Caution"
        }
    }

    var tone: StatusTone {
        switch self {
        case .note: .neutral
        case .tip, .important: .accent
        case .warning: .warning
        case .caution: .danger
        }
    }

    var glyph: String {
        switch self {
        case .note, .tip, .important: "info"
        case .warning: "triangle-alert"
        case .caution: "circle-alert"
        }
    }
}

struct MarkdownListItem: Equatable {
    let text: String
    let indent: Int
}

struct MarkdownOrderedItem: Equatable {
    let index: Int
    let text: String
    let indent: Int
}

struct MarkdownCheckItem: Equatable {
    let checked: Bool
    let text: String
}

struct MarkdownKeyValueRow: Equatable {
    let key: String
    let value: String
    let statusTone: StatusTone?
}

enum MarkdownBlock: Equatable {
    case heading(level: Int, text: String)
    case paragraph(text: String)
    case unorderedList(items: [MarkdownListItem])
    case orderedList(items: [MarkdownOrderedItem])
    case checklist(items: [MarkdownCheckItem])
    case keyValueList(rows: [MarkdownKeyValueRow])
    case codeBlock(language: String?, code: String)
    case diffBlock(patch: String)
    case table(headers: [String], alignments: [MarkdownTableAlign], rows: [[String]])
    case blockquote(text: String)
    case callout(kind: MarkdownCalloutKind, text: String)
    case divider
}

// MARK: - Pure Swift Block Parser

enum MarkdownBlockParser {
    static func parse(_ input: String, allowDiff: Bool = true, structuredKv: Bool = true) -> [MarkdownBlock] {
        let normalized = input.replacingOccurrences(of: "\r\n", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        var blocks: [MarkdownBlock] = []
        var i = 0

        while i < lines.count {
            let raw = lines[i]
            let trimmed = raw.trimmingCharacters(in: .whitespaces)

            if trimmed.isEmpty {
                i += 1
                continue
            }

            // 1. Fenced code block (```lang or ~~~lang)
            if let fence = parseFenceHeader(trimmed) {
                var codeLines: [String] = []
                i += 1
                while i < lines.count && !lines[i].trimmingCharacters(in: .whitespaces).hasPrefix(fence.marker) {
                    codeLines.append(lines[i])
                    i += 1
                }
                if i < lines.count { i += 1 }
                let joined = codeLines.joined(separator: "\n")
                if allowDiff && looksLikeUnifiedDiff(lines: codeLines, language: fence.language) {
                    blocks.append(.diffBlock(patch: joined))
                } else {
                    blocks.append(.codeBlock(language: fence.language, code: joined))
                }
                continue
            }

            // 2. Bare unified diff block
            if allowDiff && (trimmed.hasPrefix("diff --git ") || (trimmed.hasPrefix("@@ ") && trimmed.contains(" @@"))) {
                var diffLines: [String] = []
                while i < lines.count {
                    let l = lines[i]
                    let lt = l.trimmingCharacters(in: .whitespaces)
                    if !diffLines.isEmpty && lt.isEmpty { break }
                    if diffLines.isEmpty
                        || l.hasPrefix("diff --git ")
                        || l.hasPrefix("index ")
                        || l.hasPrefix("--- ")
                        || l.hasPrefix("+++ ")
                        || l.hasPrefix("@@ ")
                        || l.hasPrefix("+")
                        || l.hasPrefix("-")
                        || l.hasPrefix(" ")
                        || l.hasPrefix("\\")
                    {
                        diffLines.append(l)
                        i += 1
                    } else {
                        break
                    }
                }
                blocks.append(.diffBlock(patch: diffLines.joined(separator: "\n")))
                continue
            }

            // 3. Heading (# .. ####)
            if let heading = parseHeading(trimmed) {
                blocks.append(.heading(level: heading.level, text: heading.text))
                i += 1
                continue
            }

            // 4. Horizontal rule
            if isHorizontalRule(trimmed) {
                blocks.append(.divider)
                i += 1
                continue
            }

            // 5. Blockquote / GitHub callout
            if trimmed.hasPrefix(">") {
                var quoteLines: [String] = []
                while i < lines.count {
                    let qt = lines[i].trimmingCharacters(in: .whitespaces)
                    guard qt.hasPrefix(">") else { break }
                    var content = String(qt.dropFirst())
                    if content.hasPrefix(" ") { content.removeFirst() }
                    if !quoteLines.isEmpty && parseCalloutHeader(content.trimmingCharacters(in: .whitespaces)) != nil {
                        break
                    }
                    quoteLines.append(content)
                    i += 1
                }
                let first = quoteLines.first?.trimmingCharacters(in: .whitespaces) ?? ""
                if let callout = parseCalloutHeader(first) {
                    var rest: [String] = []
                    if !callout.remainder.isEmpty { rest.append(callout.remainder) }
                    if quoteLines.count > 1 { rest.append(contentsOf: quoteLines.dropFirst()) }
                    blocks.append(.callout(kind: callout.kind, text: rest.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)))
                } else {
                    blocks.append(.blockquote(text: quoteLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)))
                }
                continue
            }

            // 6. Markdown table
            if trimmed.contains("|"), i + 1 < lines.count,
               let alignments = parseTableSeparator(lines[i + 1]) {
                let headers = splitTableRow(raw)
                if headers.count == alignments.count {
                    i += 2
                    var rows: [[String]] = []
                    while i < lines.count {
                        let rt = lines[i].trimmingCharacters(in: .whitespaces)
                        guard !rt.isEmpty && rt.contains("|") else { break }
                        var cells = splitTableRow(lines[i])
                        while cells.count < headers.count { cells.append("") }
                        rows.append(Array(cells.prefix(headers.count)))
                        i += 1
                    }
                    blocks.append(.table(headers: headers, alignments: alignments, rows: rows))
                    continue
                }
            }

            // 7. Checklist (- [x] / - [ ])
            if parseCheckItem(trimmed) != nil {
                var items: [MarkdownCheckItem] = []
                while i < lines.count, let item = parseCheckItem(lines[i].trimmingCharacters(in: .whitespaces)) {
                    items.append(item)
                    i += 1
                }
                blocks.append(.checklist(items: items))
                continue
            }

            // 8. Ordered list (1. item)
            if parseOrderedItem(lines[i]) != nil {
                var items: [MarkdownOrderedItem] = []
                while i < lines.count, let item = parseOrderedItem(lines[i]) {
                    items.append(item)
                    i += 1
                }
                blocks.append(.orderedList(items: items))
                continue
            }

            // 9. Unordered list (possibly nested or upgraded to KV summary card)
            if parseBulletText(trimmed) != nil {
                var items: [MarkdownListItem] = []
                while i < lines.count {
                    let curRaw = lines[i]
                    let curTrim = curRaw.trimmingCharacters(in: .whitespaces)
                    if curTrim.isEmpty || parseCheckItem(curTrim) != nil { break }
                    guard let text = parseBulletText(curTrim) else { break }
                    items.append(MarkdownListItem(text: text, indent: leadingIndent(curRaw)))
                    i += 1
                }
                let allTopLevel = items.count >= 2 && items.allSatisfy { $0.indent == 0 }
                if structuredKv && allTopLevel {
                    let kvRows = items.compactMap { parseKeyValueBullet($0.text) }
                    if kvRows.count == items.count {
                        blocks.append(.keyValueList(rows: kvRows))
                        continue
                    }
                }
                blocks.append(.unorderedList(items: items))
                continue
            }

            // 10. Paragraph
            var pLines = [trimmed]
            i += 1
            while i < lines.count {
                let nextTrim = lines[i].trimmingCharacters(in: .whitespaces)
                if nextTrim.isEmpty { break }
                if parseFenceHeader(nextTrim) != nil
                    || parseHeading(nextTrim) != nil
                    || nextTrim.hasPrefix(">")
                    || isHorizontalRule(nextTrim)
                    || parseBulletText(nextTrim) != nil
                    || parseOrderedItem(lines[i]) != nil
                    || (allowDiff && nextTrim.hasPrefix("diff --git "))
                    || (nextTrim.contains("|") && i + 1 < lines.count && parseTableSeparator(lines[i + 1]) != nil)
                {
                    break
                }
                pLines.append(nextTrim)
                i += 1
            }
            blocks.append(.paragraph(text: pLines.joined(separator: "\n")))
        }

        return blocks
    }

    static func isSafeHTTPURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            return false
        }
        return url.user == nil && url.password == nil
    }

    static func detectLeadingStatusTone(_ value: String) -> StatusTone? {
        let clean = value
            .replacingOccurrences(of: "**", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        guard !clean.isEmpty else { return nil }
        if matchesLeadingWord(clean, words: ["passed", "pass", "ok", "installed", "deployed", "healthy", "connected", "verified", "done", "complete", "completed", "ready"]) {
            return .success
        }
        if matchesLeadingWord(clean, words: ["failed", "fail", "error", "blocked", "denied", "expired", "broken", "crash", "crashed", "timeout"]) {
            return .danger
        }
        if matchesLeadingWord(clean, words: ["pending", "warning", "needs", "paused", "waiting", "stale", "partial", "unverified", "reconnecting"]) {
            return .warning
        }
        return nil
    }

    private static func matchesLeadingWord(_ text: String, words: [String]) -> Bool {
        guard let firstWord = text.split(whereSeparator: { !$0.isLetter }).first else { return false }
        return words.contains(String(firstWord))
    }

    private static func parseFenceHeader(_ trimmed: String) -> (marker: String, language: String?)? {
        let char: Character
        if trimmed.hasPrefix("```") { char = "`" }
        else if trimmed.hasPrefix("~~~") { char = "~" }
        else { return nil }
        let count = trimmed.prefix(while: { $0 == char }).count
        guard count >= 3 else { return nil }
        let rest = trimmed.dropFirst(count).trimmingCharacters(in: .whitespaces)
        let lang = rest.split(whereSeparator: { $0.isWhitespace }).first.map(String.init)
        return (String(repeating: char, count: count), (lang?.isEmpty == false) ? lang : nil)
    }

    private static func looksLikeUnifiedDiff(lines: [String], language: String?) -> Bool {
        let lower = language?.lowercased() ?? ""
        if lower == "diff" || lower == "patch" { return true }
        guard lines.count >= 2 else { return false }
        let hasHeader = lines.contains { $0.hasPrefix("diff --git ") || $0.hasPrefix("@@ ") }
        let hasChanges = lines.contains { $0.hasPrefix("+") || $0.hasPrefix("-") }
        return hasHeader && hasChanges
    }

    private static func parseHeading(_ trimmed: String) -> (level: Int, text: String)? {
        let hashes = trimmed.prefix(while: { $0 == "#" }).count
        guard (1...4).contains(hashes) else { return nil }
        let rest = trimmed.dropFirst(hashes)
        guard rest.hasPrefix(" ") else { return nil }
        return (hashes, rest.trimmingCharacters(in: .whitespaces))
    }

    private static func isHorizontalRule(_ trimmed: String) -> Bool {
        guard trimmed.count >= 3 else { return false }
        let first = trimmed.first!
        guard first == "-" || first == "*" || first == "_" else { return false }
        return trimmed.allSatisfy { $0 == first }
    }

    private static func parseCalloutHeader(_ firstLine: String) -> (kind: MarkdownCalloutKind, remainder: String)? {
        guard firstLine.hasPrefix("[!"), let close = firstLine.firstIndex(of: "]") else { return nil }
        let tag = String(firstLine[firstLine.index(firstLine.startIndex, offsetBy: 2)..<close]).uppercased()
        guard let kind = MarkdownCalloutKind(rawValue: tag) else { return nil }
        let rem = firstLine[firstLine.index(after: close)...].trimmingCharacters(in: .whitespaces)
        return (kind, rem)
    }

    private static func splitTableRow(_ line: String) -> [String] {
        var trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("|") { trimmed.removeFirst() }
        if trimmed.hasSuffix("|") { trimmed.removeLast() }
        var cells: [String] = []
        var current = ""
        var iter = trimmed.makeIterator()
        while let ch = iter.next() {
            if ch == "\\", let next = iter.next() {
                if next == "|" { current.append("|") }
                else { current.append(ch); current.append(next) }
            } else if ch == "|" {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
            } else {
                current.append(ch)
            }
        }
        cells.append(current.trimmingCharacters(in: .whitespaces))
        return cells
    }

    private static func parseTableSeparator(_ line: String) -> [MarkdownTableAlign]? {
        guard line.contains("|") else { return nil }
        let cells = splitTableRow(line)
        guard !cells.isEmpty else { return nil }
        var aligns: [MarkdownTableAlign] = []
        for cell in cells {
            guard cell.count >= 2 else { return nil }
            let startsColon = cell.hasPrefix(":")
            let endsColon = cell.hasSuffix(":")
            var core = cell
            if startsColon { core.removeFirst() }
            if endsColon { core.removeLast() }
            guard core.count >= 2 && core.allSatisfy({ $0 == "-" }) else { return nil }
            if startsColon && endsColon { aligns.append(.center) }
            else if endsColon { aligns.append(.right) }
            else { aligns.append(.left) }
        }
        return aligns
    }

    private static func parseBulletText(_ trimmed: String) -> String? {
        guard trimmed.count >= 2 else { return nil }
        let first = trimmed.first!
        guard first == "-" || first == "*" || first == "+" else { return nil }
        let second = trimmed[trimmed.index(after: trimmed.startIndex)]
        guard second == " " else { return nil }
        return trimmed.dropFirst(2).trimmingCharacters(in: .whitespaces)
    }

    private static func parseCheckItem(_ trimmed: String) -> MarkdownCheckItem? {
        guard let body = parseBulletText(trimmed), body.count >= 4 else { return nil }
        if body.hasPrefix("[x] ") || body.hasPrefix("[X] ") {
            return MarkdownCheckItem(checked: true, text: String(body.dropFirst(4)).trimmingCharacters(in: .whitespaces))
        }
        if body.hasPrefix("[ ] ") {
            return MarkdownCheckItem(checked: false, text: String(body.dropFirst(4)).trimmingCharacters(in: .whitespaces))
        }
        return nil
    }

    private static func parseOrderedItem(_ rawLine: String) -> MarkdownOrderedItem? {
        let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
        let digits = trimmed.prefix(while: { $0.isASCII && $0.isNumber })
        guard !digits.isEmpty, let num = Int(digits) else { return nil }
        let afterDigits = trimmed.dropFirst(digits.count)
        guard afterDigits.hasPrefix(". ") || afterDigits.hasPrefix(") ") else { return nil }
        let body = afterDigits.dropFirst(2).trimmingCharacters(in: .whitespaces)
        return MarkdownOrderedItem(index: num, text: body, indent: leadingIndent(rawLine))
    }

    private static func leadingIndent(_ rawLine: String) -> Int {
        var spaces = 0
        for ch in rawLine {
            if ch == " " { spaces += 1 }
            else if ch == "\t" { spaces += 2 }
            else { break }
        }
        return min(3, spaces / 2)
    }

    private static func parseKeyValueBullet(_ text: String) -> MarkdownKeyValueRow? {
        let t = text.trimmingCharacters(in: .whitespaces)
        guard t.hasPrefix("**") else { return nil }
        let afterOpen = t.dropFirst(2)
        guard let closeRange = afterOpen.range(of: "**") else { return nil }
        let inside = String(afterOpen[..<closeRange.lowerBound])
        guard !inside.contains("\n"), !inside.isEmpty, inside.count <= 64 else { return nil }
        let afterClose = afterOpen[closeRange.upperBound...]

        let key: String
        let valueRaw: Substring
        if inside.hasSuffix(":") && afterClose.hasPrefix(" ") {
            key = String(inside.dropLast()).trimmingCharacters(in: .whitespaces)
            valueRaw = afterClose.dropFirst()
        } else if afterClose.hasPrefix(": ") {
            key = inside.trimmingCharacters(in: .whitespaces)
            valueRaw = afterClose.dropFirst(2)
        } else {
            return nil
        }

        let value = String(valueRaw).trimmingCharacters(in: .whitespaces)
        guard !key.isEmpty && !value.isEmpty else { return nil }
        return MarkdownKeyValueRow(key: key, value: value, statusTone: detectLeadingStatusTone(value))
    }

    // MARK: - Inline Balancing, Preview & Plain Summary Helpers

    private static func countOccurrences(of needle: String, in haystack: String) -> Int {
        guard !needle.isEmpty else { return 0 }
        var count = 0
        var searchStart = haystack.startIndex
        while let found = haystack.range(of: needle, range: searchStart..<haystack.endIndex) {
            count += 1
            searchStart = found.upperBound
        }
        return count
    }

    /// Balances truncated inline Markdown tokens (`**` and `` ` ``) so ellipsized
    /// headlines and previews never leak raw syntax markers.
    static func balanceInlineTokens(_ raw: String) -> String {
        var out = raw
        if out.filter({ $0 == "`" }).count % 2 == 1, let lastTick = out.lastIndex(of: "`") {
            out.remove(at: lastTick)
        }
        if countOccurrences(of: "**", in: out) % 2 == 1 {
            if out.hasSuffix("...") {
                out = String(out.dropLast(3)) + "**..."
            } else if out.hasSuffix("…") {
                out = String(out.dropLast(1)) + "**…"
            } else if let lastBold = out.range(of: "**", options: .backwards) {
                out.removeSubrange(lastBold)
            }
        }
        return out
    }

    private static func stripBlockPrefix(_ line: String) -> String {
        var s = line.trimmingCharacters(in: .whitespaces)
        if let headingRange = s.range(of: #"^#{1,6}\s+"#, options: .regularExpression) {
            s = String(s[headingRange.upperBound...])
        } else if let quoteRange = s.range(of: #"^>\s?(?:\[![A-Z]+\]\s*)?"#, options: .regularExpression) {
            s = String(s[quoteRange.upperBound...])
        } else if let checkRange = s.range(of: #"^[-*+]\s+\[[xX ]\]\s+"#, options: .regularExpression) {
            s = String(s[checkRange.upperBound...])
        } else if let bulletRange = s.range(of: #"^[-*+•]\s+"#, options: .regularExpression) {
            s = String(s[bulletRange.upperBound...])
        } else if let ordRange = s.range(of: #"^\d+[.)]\s+"#, options: .regularExpression) {
            s = String(s[ordRange.upperBound...])
        }
        return s.trimmingCharacters(in: .whitespaces)
    }

    private static func flattenToPreviewText(_ raw: String) -> String {
        let lines = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: false)
        var parts: [String] = []
        for rawLine in lines {
            let trimmed = String(rawLine).trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty { continue }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") { continue }
            if isHorizontalRule(trimmed) { continue }
            let cleaned = stripBlockPrefix(trimmed)
            if !cleaned.isEmpty {
                parts.append(cleaned)
            }
        }
        return parts.joined(separator: " ")
    }

    /// Plain-text summary with Markdown markers stripped for accessibility or non-attributed fallbacks.
    static func plainSummary(_ raw: String) -> String {
        var text = flattenToPreviewText(raw)
        // [label](url) -> label
        if let linkRegex = try? NSRegularExpression(pattern: #"\[([^\]]+)\]\([^)]+\)"#) {
            let range = NSRange(text.startIndex..<text.endIndex, in: text)
            text = linkRegex.stringByReplacingMatches(in: text, range: range, withTemplate: "$1")
        }
        text = text.replacingOccurrences(of: "**", with: "")
        text = text.replacingOccurrences(of: "__", with: "")
        text = text.replacingOccurrences(of: "`", with: "")
        text = text.replacingOccurrences(of: "*", with: "")
        return text
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func isCommitSHA(_ s: String) -> Bool {
        let t = s.trimmingCharacters(in: .whitespaces)
        guard (7...40).contains(t.count) else { return false }
        let hex = CharacterSet(charactersIn: "0123456789abcdefABCDEF")
        guard t.unicodeScalars.allSatisfy({ hex.contains($0) }) else { return false }
        return t.contains(where: { $0.isLetter }) && t.contains(where: { $0.isNumber })
    }

    /// Renders inline Markdown with balanced truncated tokens, Rule #5 emphasis
    /// (zero italics), bold weight preservation, SHA-aware inline code chips,
    /// and strict safe-URL filtering.
    static func inlineAttributed(
        _ raw: String,
        font: Font,
        color: Color,
        allowLinks: Bool = true
    ) -> AttributedString {
        let balanced = balanceInlineTokens(raw)
        let options = AttributedString.MarkdownParsingOptions(
            allowsExtendedAttributes: false,
            interpretedSyntax: .inlineOnlyPreservingWhitespace,
            failurePolicy: .returnPartiallyParsedIfPossible
        )
        guard let parsed = try? AttributedString(markdown: balanced, options: options) else {
            return AttributedString(plainSummary(balanced))
        }
        var out = parsed
        out.foregroundColor = color
        for run in parsed.runs {
            if let intent = run.inlinePresentationIntent {
                var updatedIntent = intent
                if intent.contains(.emphasized) {
                    // Rule #5: replace italic emphasis with medium weight.
                    updatedIntent.remove(.emphasized)
                    out[run.range].font = font.weight(intent.contains(.stronglyEmphasized) ? .bold : .medium)
                } else if intent.contains(.stronglyEmphasized) {
                    // Ensure **bold** stands out even inside semibold row titles.
                    out[run.range].font = font.weight(.bold)
                }
                if updatedIntent != intent {
                    out[run.range].inlinePresentationIntent = updatedIntent.isEmpty ? nil : updatedIntent
                }
                if intent.contains(.code) {
                    let snippet = String(parsed[run.range].characters)
                    out[run.range].font = Theme.monoSmall
                    if isCommitSHA(snippet) {
                        out[run.range].foregroundColor = Theme.accent
                        out[run.range].backgroundColor = Theme.accentTint
                    } else {
                        out[run.range].foregroundColor = Theme.ink
                        out[run.range].backgroundColor = Theme.surfaceInset
                    }
                }
            }
            if let url = run.link {
                if allowLinks && isSafeHTTPURL(url) {
                    out[run.range].foregroundColor = Theme.accent
                    out[run.range].underlineStyle = .single
                } else {
                    out[run.range].link = nil
                }
            }
        }
        return out
    }

    /// Formats multi-line or heading/list Markdown as a clean single-paragraph
    /// inline `AttributedString` for tappable row headlines and compact previews.
    static func previewAttributed(_ raw: String, font: Font, color: Color) -> AttributedString {
        let flattened = flattenToPreviewText(raw)
        return inlineAttributed(flattened, font: font, color: color, allowLinks: false)
    }
}

// MARK: - Inline Text Styling (Rule #5: Zero italics, styled inline code chips, safe links)

struct RichFormattedInline: View {
    let text: String
    var font: Font = Theme.body
    var color: Color = Theme.ink

    init(_ text: String, font: Font = Theme.body, color: Color = Theme.ink) {
        self.text = text
        self.font = font
        self.color = color
    }

    private var attributed: AttributedString {
        MarkdownBlockParser.inlineAttributed(text, font: font, color: color, allowLinks: true)
    }

    var body: some View {
        Text(attributed)
            .font(font)
            .foregroundStyle(color)
            .lineSpacing(3)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
            .tint(Theme.accent)
    }
}

// MARK: - Rich Markdown View

/// Full Edith Design System block-level Markdown renderer for transcripts and surfaces.
/// Uses Theme/DS tokens exclusively, zero italics (Rule #5), and safe http(s) links only.
struct RichMarkdownView: View {
    let text: String
    var compact: Bool = false
    var allowDiff: Bool = true
    var structuredKv: Bool = true
    var presentation: MessagePresentation? = nil

    init(
        _ text: String,
        compact: Bool = false,
        allowDiff: Bool = true,
        structuredKv: Bool = true,
        presentation: MessagePresentation? = nil
    ) {
        self.text = text
        self.compact = compact
        self.allowDiff = allowDiff
        self.structuredKv = structuredKv
        self.presentation = presentation
    }

    private var blocks: [MarkdownBlock] {
        MarkdownBlockParser.parse(text, allowDiff: allowDiff, structuredKv: structuredKv)
    }

    private var bodyFont: Font { compact ? Theme.secondary : Theme.body }
    private var blockSpacing: CGFloat { compact ? DS.s2 : DS.s3 }

    var body: some View {
        VStack(alignment: .leading, spacing: blockSpacing) {
            if let presentation, presentation.layout != .plain {
                presentationBar(presentation)
            }

            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                blockView(block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func presentationBar(_ p: MessagePresentation) -> some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            HStack(spacing: DS.s2) {
                StatusPill(label: p.label, tone: p.tone.statusTone, dot: false, compact: true)
                if p.needsUserAction {
                    StatusPill(label: "Needs action", tone: .warning, dot: false, compact: true)
                }
                Spacer(minLength: DS.s1)
                if p.source == "jev" {
                    Text("jev")
                        .font(Theme.micro)
                        .foregroundStyle(Theme.muted)
                }
            }
            InsetDivider(color: Theme.lineSoft)
        }
    }

    @ViewBuilder
    private func blockView(_ block: MarkdownBlock) -> some View {
        switch block {
        case .heading(let level, let headingText):
            RichFormattedInline(headingText, font: headingFont(level), color: level == 4 ? Theme.muted : Theme.ink)
                .padding(.top, level <= 2 ? DS.s1 : 0)

        case .paragraph(let pText):
            RichFormattedInline(pText, font: bodyFont, color: Theme.ink)

        case .unorderedList(let items):
            VStack(alignment: .leading, spacing: DS.s1 + 2) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: DS.s2) {
                        Group {
                            if item.indent == 0 {
                                Circle().fill(Theme.accent).frame(width: 5, height: 5)
                            } else {
                                Circle().strokeBorder(Theme.muted, lineWidth: 1.25).frame(width: 5, height: 5)
                            }
                        }
                        .alignmentGuide(.firstTextBaseline) { d in d[VerticalAlignment.center] + 3 }
                        RichFormattedInline(item.text, font: bodyFont, color: Theme.ink)
                    }
                    .padding(.leading, CGFloat(item.indent) * DS.s4)
                }
            }

        case .orderedList(let items):
            VStack(alignment: .leading, spacing: DS.s1 + 2) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: DS.s2) {
                        Text("\(item.index).")
                            .font(Theme.secondary.monospacedDigit().weight(.medium))
                            .foregroundStyle(Theme.muted)
                            .frame(minWidth: 18, alignment: .trailing)
                        RichFormattedInline(item.text, font: bodyFont, color: Theme.ink)
                    }
                    .padding(.leading, CGFloat(item.indent) * DS.s4)
                }
            }

        case .checklist(let items):
            VStack(alignment: .leading, spacing: DS.s1 + 2) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .top, spacing: DS.s2) {
                        if item.checked {
                            Glyph("circle-check", size: 15)
                                .foregroundStyle(Theme.success)
                                .padding(.top, 2)
                        } else {
                            Circle()
                                .strokeBorder(Theme.muted, lineWidth: 1.4)
                                .frame(width: 14, height: 14)
                                .padding(.top, 3)
                        }
                        RichFormattedInline(
                            item.text,
                            font: bodyFont,
                            color: item.checked ? Theme.muted : Theme.ink
                        )
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("\(item.checked ? "Completed" : "Pending"): \(item.text)")
                }
            }

        case .keyValueList(let rows):
            GroupedListCard(
                background: Theme.surfaceInset,
                borderColor: Theme.lineSoft,
                cornerRadius: DS.rControl
            ) {
                ForEach(Array(rows.enumerated()), id: \.offset) { idx, row in
                    if idx > 0 {
                        InsetDivider(inset: DS.s3, color: Theme.lineSoft)
                    }
                    VStack(alignment: .leading, spacing: DS.s1) {
                        Text(row.key)
                            .font(Theme.micro.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                        HStack(alignment: .top, spacing: DS.s2) {
                            if let tone = row.statusTone {
                                Circle()
                                    .fill(tone.foreground)
                                    .frame(width: 7, height: 7)
                                    .padding(.top, 6)
                            }
                            RichFormattedInline(row.value, font: Theme.secondary, color: Theme.ink)
                        }
                    }
                    .padding(.horizontal, DS.s3)
                    .padding(.vertical, DS.s2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }

        case .codeBlock(let language, let code):
            CodeBlock(
                text: code,
                label: language,
                copyable: true,
                copyAccessibilityLabel: "Copy \(language ?? "code") snippet",
                maxHeight: 280,
                inset: true
            )

        case .diffBlock(let patch):
            DiffView(patch: patch, title: diffFileName(from: patch))

        case .table(let headers, let alignments, let rows):
            tableBlock(headers: headers, alignments: alignments, rows: rows)

        case .blockquote(let qText):
            HStack(alignment: .top, spacing: DS.s3) {
                RoundedRectangle(cornerRadius: 2, style: .continuous)
                    .fill(Theme.accent)
                    .frame(width: 3)
                RichFormattedInline(qText, font: Theme.secondary, color: Theme.muted)
                    .padding(.vertical, DS.s1)
            }
            .padding(.horizontal, DS.s3)
            .padding(.vertical, DS.s2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.surfaceInset, in: RoundedRectangle(cornerRadius: DS.rChip, style: .continuous))

        case .callout(let kind, let cText):
            Notice(
                text: cText.isEmpty ? kind.title : "\(kind.title): \(cText)",
                icon: kind.glyph,
                tone: kind.tone
            )

        case .divider:
            InsetDivider(color: Theme.lineSoft)
                .padding(.vertical, DS.s1)
        }
    }

    private func headingFont(_ level: Int) -> Font {
        switch level {
        case 1: Theme.sectionTitle
        case 2: Theme.cardTitle
        case 3: Theme.rowTitle
        default: Theme.meta.weight(.semibold)
        }
    }

    private func diffFileName(from patch: String) -> String? {
        for line in patch.split(separator: "\n") where line.hasPrefix("diff --git a/") {
            let parts = line.split(separator: " ")
            if parts.count >= 4 {
                return String(parts[3].dropFirst(2))
            }
        }
        return nil
    }

    private func tableBlock(headers: [String], alignments: [MarkdownTableAlign], rows: [[String]]) -> some View {
        ScrollView(.horizontal, showsIndicators: true) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 0) {
                    ForEach(Array(headers.enumerated()), id: \.offset) { col, header in
                        let align = col < alignments.count ? alignments[col] : .left
                        Text(header)
                            .font(Theme.micro.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                            .multilineTextAlignment(align.textAlignment)
                            .padding(.horizontal, DS.s3)
                            .padding(.vertical, DS.s2)
                            .frame(minWidth: 88, alignment: align.alignment)
                    }
                }
                .background(Theme.surfaceInset)

                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    InsetDivider(color: Theme.lineSoft)
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(Array(row.enumerated()), id: \.offset) { col, cell in
                            let align = col < alignments.count ? alignments[col] : .left
                            RichFormattedInline(cell, font: Theme.meta, color: Theme.ink)
                                .multilineTextAlignment(align.textAlignment)
                                .padding(.horizontal, DS.s3)
                                .padding(.vertical, DS.s2)
                                .frame(minWidth: 88, alignment: align.alignment)
                        }
                    }
                }
            }
        }
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                .strokeBorder(Theme.line, lineWidth: DS.hairline)
        }
    }
}
