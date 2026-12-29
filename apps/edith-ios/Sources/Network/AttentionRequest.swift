import Foundation

struct NativeOption: Decodable, Identifiable, Equatable {
    let id, label, decision: String
    let description, tone: String?
    let interactive: Bool
}

enum EvidenceProvenance: Equatable {
    case native
    case reported
    case unverified

    var detailLabel: String {
        switch self {
        case .native: "Native request"
        case .reported: "Agent report"
        case .unverified: "Unverified context"
        }
    }

    var metadataPrefix: String? {
        switch self {
        case .native: nil
        case .reported: "Agent report"
        case .unverified: "Unverified"
        }
    }
}

struct AttentionRequest: Decodable, Identifiable, Equatable {
    let id, title, summary, source, kind, product, status: String
    let sessionId, host, reason, operationDigest, decisionUnavailableReason, project, taskId: String?
    let decision, decisionOptionId, expiresAt, responseWindowEndsAt, createdAt, updatedAt: String?
    let scopeRedacted: Bool
    private let operation: Operation
    private let options: [NativeOption]?
    private let authorized: Bool

    private enum CodingKeys: String, CodingKey {
        case id, title, summary, source, kind, product, status
        case sessionId, host, reason, operationDigest, decisionUnavailableReason, project, taskId
        case decision, decisionOptionId, expiresAt, responseWindowEndsAt, createdAt, updatedAt, scopeRedacted, operation
        case options = "nativeOptions"
        case authorized = "canDecide"
    }

    var nativeOptions: [NativeOption] { options ?? [] }
    var interactiveOptions: [NativeOption] { nativeOptions.filter(\.interactive) }
    var operationText: String { operation.text }

    var commandPreview: String? {
        guard let raw = operation.command else { return nil }
        let collapsed = raw.split(whereSeparator: { $0.isWhitespace || $0.isNewline }).joined(separator: " ")
        return collapsed.isEmpty ? nil : collapsed
    }

    var productDisplayName: String {
        switch product {
        case "claude-code": "Claude Code"
        case "codex": "Codex"
        case "openclaw": "OpenClaw"
        case "cursor": "Cursor"
        case "cursor-agent": "Cursor Agent"
        case "gemini-cli": "Gemini CLI"
        case "devin": "Devin"
        case "antigravity": "Antigravity"
        default: product.replacingOccurrences(of: "-", with: " ").capitalized
        }
    }

    var isCommandHeadline: Bool {
        commandPreview != nil && (
            title.caseInsensitiveCompare("Run a command") == .orderedSame ||
            title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        )
    }

    private static let genericReportedTitles: Set<String> = [
        "work is blocked",
        "an agent has a question",
        "an agent reported a failure"
    ]

    var isGenericReportedTitle: Bool {
        Self.genericReportedTitles.contains(
            title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        )
    }

    var kindBadgeLabel: String? {
        guard isGenericReportedTitle || source == "reported" else { return nil }
        switch kind.lowercased() {
        case "blocked": return "Blocked"
        case "question": return "Question"
        case "failed": return "Failed"
        case "permission": return "Permission"
        default:
            let cleaned = kind.trimmingCharacters(in: .whitespacesAndNewlines)
            return cleaned.isEmpty ? nil : cleaned.capitalized
        }
    }

    var displayHeadline: String {
        if isCommandHeadline, let commandPreview {
            return SessionGate.sanitizeRawSummary(commandPreview)
        }
        let genericNativeTitles: Set<String> = [
            "Review permission in the native agent",
            "Answer in the native agent"
        ]
        let trimmedSummary = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        if (isGenericReportedTitle || genericNativeTitles.contains(title)),
           !trimmedSummary.isEmpty,
           trimmedSummary != "Review this request in the native agent." {
            return SessionGate.cleanProseHeadline(trimmedSummary)
        }
        return SessionGate.cleanProseHeadline(title)
    }

    static func normalizeProductCopy(_ text: String) -> String {
        text.replacingOccurrences(
            of: #"\bEngram\b"#,
            with: "Edith",
            options: .regularExpression
        )
    }

    var displayUnavailableReason: String {
        let raw = decisionUnavailableReason?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let raw, !raw.isEmpty else { return "Review in the agent." }
        return Self.normalizeProductCopy(raw)
    }

    var reportCopyText: String {
        let trimmedSummary = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let primary: String
        if !trimmedSummary.isEmpty && trimmedSummary != title {
            primary = trimmedSummary
        } else {
            primary = displayHeadline
        }
        if let reason = reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
            return "\(primary)\n\n\(reason)"
        }
        return primary
    }

    func webTaskURL(baseURL: URL) -> URL? {
        guard let taskId = taskId?.trimmingCharacters(in: .whitespacesAndNewlines),
              taskId.range(of: "^task_[a-f0-9]{32}$", options: .regularExpression) != nil else {
            return nil
        }
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        components?.path = "/app"
        components?.percentEncodedFragment = "jobs?job=\(taskId)"
        return components?.url
    }

    var createdDate: Date? {
        createdAt.flatMap(Self.parseISO8601)
    }

    var provenance: EvidenceProvenance {
        switch source {
        case "native": .native
        case "reported": .reported
        default: .unverified
        }
    }

    var isActionable: Bool { canDecide }

    var isAwaitingConfirmation: Bool {
        ["decision_queued", "decision_returned", "acknowledged"].contains(status) && !isExpired
    }

    var isPendingReadOnly: Bool {
        status == "pending" && !canDecide && !isExpired
    }

    var needsReview: Bool {
        isActionable || isPendingReadOnly
    }

    var includedInAllInbox: Bool {
        isActionable || isPendingReadOnly || isAwaitingConfirmation
    }

    var isExpired: Bool {
        isExpired(relativeTo: Date())
    }

    func isExpired(relativeTo now: Date) -> Bool {
        if status == "expired" || status == "superseded" || status == "response_window_ended" { return true }
        for deadline in [expiresAt, responseWindowEndsAt].compactMap({ $0 }) {
            if let date = Self.parseISO8601(deadline), date <= now { return true }
        }
        // Execution requests without an explicit expiry time out after 24h regardless of source.
        // Open checkpoint reports (id prefix "erp_") stay current until superseded.
        if !id.hasPrefix("erp_"),
           ["pending", "decision_queued"].contains(status),
           expiresAt == nil, let createdDate,
           now.timeIntervalSince(createdDate) >= 86_400 {
            return true
        }
        return false
    }

    func relativeAgeText(relativeTo now: Date = .now) -> String? {
        guard let createdDate else { return nil }
        return Self.relativeAge(from: createdDate, relativeTo: now)
    }

    static func relativeAge(from date: Date, relativeTo now: Date = .now) -> String {
        let seconds = max(0, Int(now.timeIntervalSince(date)))
        if seconds < 60 { return "just now" }
        if seconds < 3600 { return "\(seconds / 60)m ago" }
        if seconds < 86_400 { return "\(seconds / 3600)h ago" }
        return "\(seconds / 86_400)d ago"
    }

    func rowMetadataSegments(relativeTo now: Date = .now) -> [String] {
        var segments: [String] = []
        if provenance == .unverified {
            segments.append("Unverified")
        }
        segments.append(contentsOf: [productDisplayName, project, relativeAgeText(relativeTo: now)]
            .compactMap { value -> String? in
                guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                    return nil
                }
                return trimmed
            })
        return segments
    }

    func detailMetadataSegments(relativeTo now: Date = .now) -> [String] {
        [provenance.detailLabel, productDisplayName, project, relativeAgeText(relativeTo: now)]
            .compactMap { value -> String? in
                guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                    return nil
                }
                return trimmed
            }
    }

    var metadataLine: String {
        let origin: String
        if let prefix = provenance.metadataPrefix {
            origin = "\(prefix) · \(productDisplayName)"
        } else {
            origin = productDisplayName
        }
        return [origin, project, relativeAgeText()]
            .compactMap { value -> String? in
                guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                    return nil
                }
                return trimmed
            }
            .joined(separator: " · ")
    }

    static func parseISO8601(_ value: String) -> Date? {
        (try? Date(value, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
            ?? (try? Date(value, strategy: .iso8601))
    }

    var canDecide: Bool {
        guard authorized, source == "native", status == "pending", !scopeRedacted, !isExpired,
              kind == "permission" || (kind == "question" && !interactiveOptions.isEmpty),
              ["claude-code", "codex", "openclaw", "cursor", "cursor-agent", "gemini-cli", "devin", "antigravity"].contains(product),
              id.hasPrefix("ear_"), Data(gatewayHex: String(id.dropFirst(4)), count: 16) != nil,
              let operationDigest, Data(gatewayHex: operationDigest, count: 32) != nil,
              operation.complete, !operationText.isEmpty, nativeOptions.count <= 8,
              Set(nativeOptions.map(\.id)).count == nativeOptions.count else { return false }
        for deadline in [expiresAt, responseWindowEndsAt].compactMap({ $0 }) {
            guard let date = Self.parseISO8601(deadline), date > Date() else { return false }
        }
        return true
    }

    /// Keep native option identifiers intact. A question's free-text answer
    /// uses the gateway's explicit custom option and cannot imply a generic yes.
    func decisionBody(choice: String, optionID: String?, steeringNote: String?) throws -> [String: String] {
        guard canDecide, let operationDigest, ["approve", "deny"].contains(choice) else {
            throw GatewayError.unavailable
        }
        var body = ["choice": choice, "operationDigest": operationDigest]
        if let note = steeringNote?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
            guard note.utf16.count <= 1000 else { throw GatewayError.unavailable }
            body["steeringNote"] = note
        }
        if let optionID {
            if optionID == "custom" {
                guard kind == "question", choice == "approve", body["steeringNote"] != nil else {
                    throw GatewayError.unavailable
                }
            } else {
                guard interactiveOptions.contains(where: { $0.id == optionID && $0.decision == choice }) else {
                    throw GatewayError.unavailable
                }
            }
            body["optionId"] = optionID
        } else if kind != "permission" || !interactiveOptions.isEmpty {
            throw GatewayError.unavailable
        }
        return body
    }

    private struct Operation: Codable, Equatable {
        let tool, command, cwd: String?
        let resources: [String]?
        let arguments: [String: Argument]?

        var complete: Bool {
            guard let tool, !tool.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
            return command?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false || arguments?.isEmpty == false
        }

        var text: String {
            guard tool != nil else { return "" }
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
            guard let json = try? encoder.encode(self) else { return "" }
            return String(decoding: json, as: UTF8.self)
        }
    }

    // Tool arguments may contain nested objects, arrays and nulls. Preserve
    // the entire scope for review, including values that aren't strings.
    private enum Argument: Codable, Equatable {
        case text(String), bool(Bool), number(Decimal), array([Argument]), object([String: Argument]), null

        init(from decoder: Decoder) throws {
            let value = try decoder.singleValueContainer()
            if value.decodeNil() { self = .null }
            else if let s = try? value.decode(String.self) { self = .text(s) }
            else if let b = try? value.decode(Bool.self) { self = .bool(b) }
            else if let n = try? value.decode(Decimal.self) { self = .number(n) }
            else if let list = try? value.decode([Argument].self) { self = .array(list) }
            else { self = .object(try value.decode([String: Argument].self)) }
        }

        func encode(to encoder: Encoder) throws {
            var value = encoder.singleValueContainer()
            switch self {
            case .text(let s): try value.encode(s)
            case .bool(let b): try value.encode(b)
            case .number(let n): try value.encode(n)
            case .array(let list): try value.encode(list)
            case .object(let fields): try value.encode(fields)
            case .null: try value.encodeNil()
            }
        }
    }
}
