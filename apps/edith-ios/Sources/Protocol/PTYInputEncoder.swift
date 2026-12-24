import Foundation

/// Keys on the terminal key pad. Bytes are exactly what a local keyboard sends.
/// `y` and `n` are raw characters with no Enter, so single-key TUI prompts
/// never double-confirm; the visible terminal decides whether Enter is needed.
enum QuickKey: String, CaseIterable, Identifiable, Sendable {
    case escape, tab, shiftTab, controlC, up, down, left, right, enter, yes, no

    var id: String { rawValue }

    var label: String {
        switch self {
        case .escape: "Esc"
        case .tab: "Tab"
        case .shiftTab: "⇧Tab"
        case .controlC: "Ctrl-C"
        case .up: "↑"
        case .down: "↓"
        case .left: "←"
        case .right: "→"
        case .enter: "Enter"
        case .yes: "y"
        case .no: "n"
        }
    }

    var accessibilityLabel: String {
        switch self {
        case .escape: "Escape"
        case .tab: "Tab"
        case .shiftTab: "Shift Tab"
        case .controlC: "Send Control C"
        case .up: "Up arrow"
        case .down: "Down arrow"
        case .left: "Left arrow"
        case .right: "Right arrow"
        case .enter: "Enter"
        case .yes: "Type lowercase Y"
        case .no: "Type lowercase N"
        }
    }

    var bytes: Data {
        switch self {
        case .escape: Data([0x1b])
        case .tab: Data([0x09])
        case .shiftTab: Data([0x1b, 0x5b, 0x5a])
        case .controlC: Data([0x03])
        case .up: Data([0x1b, 0x5b, 0x41])
        case .down: Data([0x1b, 0x5b, 0x42])
        case .left: Data([0x1b, 0x5b, 0x44])
        case .right: Data([0x1b, 0x5b, 0x43])
        case .enter: Data([0x0d])
        case .yes: Data([0x79])
        case .no: Data([0x6e])
        }
    }
}

/// Frames composer drafts for `PtyInput`. A draft is submitted as typed text
/// followed by exactly one carriage return (0x0D), like pressing Return.
enum PTYInputEncoder {
    enum InputError: Error, Equatable {
        case empty, multiline, tooLarge, disallowedCharacters
    }

    /// Host `PtyInput` limit; one byte is reserved for the final Enter.
    static let maxBytes = 4096

    /// Removes trailing line terminators, rejects embedded newlines and control
    /// or BiDi characters, then appends a single `\r`.
    static func submission(_ draft: String) throws -> Data {
        let text = try normalized(draft)
        var bytes = Data(text.utf8)
        bytes.append(0x0d)
        guard bytes.count <= maxBytes else { throw InputError.tooLarge }
        return bytes
    }

    /// The first problem with a draft, if any. Used to explain disabled Send.
    static func issue(for draft: String) -> InputError? {
        do {
            _ = try submission(draft)
            return nil
        } catch let error as InputError {
            return error
        } catch {
            return .disallowedCharacters
        }
    }

    /// Explicit user action: join lines with single spaces and turn tabs into
    /// spaces. Never applied silently.
    static func singleLine(_ draft: String) -> String {
        let unified = draft.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        return unified.split(separator: "\n", omittingEmptySubsequences: true)
            .map { $0.replacingOccurrences(of: "\t", with: " ").trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    private static func normalized(_ draft: String) throws -> String {
        var text = draft.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        while text.last == "\n" { text.removeLast() }
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw InputError.empty }
        guard !text.contains("\n") else { throw InputError.multiline }
        guard !text.unicodeScalars.contains(where: TerminalSanitizer.isUnsafe) else {
            throw InputError.disallowedCharacters
        }
        return text
    }
}
