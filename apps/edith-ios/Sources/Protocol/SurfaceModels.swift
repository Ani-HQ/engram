import Foundation

enum SurfaceBounds {
    static let maxSurfacesPerSession = 16
    static let maxIDBytes = 64
    static let maxTitleBytes = 160
    static let maxSubtitleBytes = 240
    static let maxBlocks = 24
    static let maxActions = 6
    static let maxActionLabelBytes = 48
    static let maxMarkdownBytes = 2048
    static let maxDiffBytes = 4096
    static let maxCodeBytes = 4096
    static let maxMetrics = 6
    static let maxKeyValueRows = 12
    static let maxChoices = 8
    static let maxChecklistItems = 12
    static let maxTimelineSteps = 12
    static let maxSelectedIDs = 16
    static let maxNoteBytes = 1024
    static let maxLabelBytes = 160
    static let maxTextBytes = 512
    static let maxLanguageBytes = 32
}

enum SurfaceWireDecode {
    static func integer<T: FixedWidthInteger>(_ value: Any?) -> T? {
        if let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() {
            return nil
        }
        if let text = value as? String {
            return T(text)
        }
        if let number = value as? NSNumber {
            return T(number.stringValue)
        }
        return nil
    }

    static func strictBool(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber,
              CFGetTypeID(number) == CFBooleanGetTypeID() else {
            return nil
        }
        return number.boolValue
    }

    static func optionalString(_ value: Any?) -> String?? {
        guard let value else { return .some(nil) }
        if value is NSNull { return .some(nil) }
        guard let string = value as? String else { return nil }
        return .some(string)
    }

    static func isValidID(_ id: String) -> Bool {
        let bytes = Array(id.utf8)
        guard (1...SurfaceBounds.maxIDBytes).contains(bytes.count) else { return false }
        return bytes.allSatisfy { (0x21...0x7e).contains($0) }
    }

    static func hasControl(_ string: String) -> Bool {
        string.unicodeScalars.contains { scalar in
            let cp = scalar.value
            return cp < 0x20 || (0x7f...0x9f).contains(cp)
        }
    }

    static func hasBadMultilineControl(_ string: String) -> Bool {
        string.unicodeScalars.contains { scalar in
            let cp = scalar.value
            return (cp < 0x20 && cp != 0x0a && cp != 0x0d && cp != 0x09) || (0x7f...0x9f).contains(cp)
        }
    }

    static func isValidSingleLine(_ string: String, maxBytes: Int) -> Bool {
        string.utf8.count <= maxBytes && !hasControl(string)
    }

    static func isValidMultiLine(_ string: String, maxBytes: Int) -> Bool {
        string.utf8.count <= maxBytes && !hasBadMultilineControl(string)
    }

    static func decodeDecimal<T: FixedWidthInteger & Decodable, K: CodingKey>(
        _ container: KeyedDecodingContainer<K>,
        forKey key: K
    ) throws -> T {
        if let text = try? container.decode(String.self, forKey: key), let parsed = T(text) {
            return parsed
        }
        if let number = try? container.decode(T.self, forKey: key) {
            return number
        }
        throw DecodingError.dataCorruptedError(forKey: key, in: container, debugDescription: "Expected decimal string or integer")
    }
}

enum SurfaceKind: String, Codable, Equatable, Sendable {
    case summary = "Summary"
    case diffReview = "DiffReview"
    case decision = "Decision"
    case progress = "Progress"
    case comparison = "Comparison"
    case custom = "Custom"
}

enum SurfaceTone: String, Codable, Equatable, Sendable {
    case neutral = "Neutral"
    case accent = "Accent"
    case warning = "Warning"
    case danger = "Danger"
    case success = "Success"
}

enum ActionStyle: String, Codable, Equatable, Sendable {
    case primary = "Primary"
    case secondary = "Secondary"
    case destructive = "Destructive"
}

enum TimelineStatus: String, Codable, Equatable, Sendable {
    case pending = "Pending"
    case active = "Active"
    case done = "Done"
    case failed = "Failed"
}

struct SurfaceMetric: Codable, Equatable, Sendable {
    let label: String
    let value: String
    let tone: SurfaceTone

    static func decode(_ object: WireObject) -> Self? {
        guard let label = object["label"] as? String,
              !label.isEmpty,
              SurfaceWireDecode.isValidSingleLine(label, maxBytes: SurfaceBounds.maxLabelBytes),
              let value = object["value"] as? String,
              SurfaceWireDecode.isValidSingleLine(value, maxBytes: SurfaceBounds.maxLabelBytes),
              let rawTone = object["tone"] as? String,
              let tone = SurfaceTone(rawValue: rawTone) else {
            return nil
        }
        return Self(label: label, value: value, tone: tone)
    }
}

struct SurfaceKeyValue: Codable, Equatable, Sendable {
    let key: String
    let value: String

    static func decode(_ object: WireObject) -> Self? {
        guard let key = object["key"] as? String,
              !key.isEmpty,
              SurfaceWireDecode.isValidSingleLine(key, maxBytes: SurfaceBounds.maxLabelBytes),
              let value = object["value"] as? String,
              SurfaceWireDecode.isValidSingleLine(value, maxBytes: SurfaceBounds.maxTextBytes) else {
            return nil
        }
        return Self(key: key, value: value)
    }
}

struct SurfaceChoice: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let label: String
    let description: String?

    static func decode(_ object: WireObject) -> Self? {
        guard let id = object["id"] as? String,
              SurfaceWireDecode.isValidID(id),
              let label = object["label"] as? String,
              !label.isEmpty,
              SurfaceWireDecode.isValidSingleLine(label, maxBytes: SurfaceBounds.maxLabelBytes),
              let description = SurfaceWireDecode.optionalString(object["description"]) else {
            return nil
        }
        if let description, !SurfaceWireDecode.isValidSingleLine(description, maxBytes: SurfaceBounds.maxSubtitleBytes) {
            return nil
        }
        return Self(id: id, label: label, description: description)
    }
}

struct SurfaceChecklistItem: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let label: String
    let checked: Bool

    static func decode(_ object: WireObject) -> Self? {
        guard let id = object["id"] as? String,
              SurfaceWireDecode.isValidID(id),
              let label = object["label"] as? String,
              !label.isEmpty,
              SurfaceWireDecode.isValidSingleLine(label, maxBytes: SurfaceBounds.maxSubtitleBytes),
              let checked = SurfaceWireDecode.strictBool(object["checked"]) else {
            return nil
        }
        return Self(id: id, label: label, checked: checked)
    }
}

struct SurfaceTimelineStep: Codable, Equatable, Sendable {
    let label: String
    let detail: String?
    let status: TimelineStatus

    static func decode(_ object: WireObject) -> Self? {
        guard let label = object["label"] as? String,
              !label.isEmpty,
              SurfaceWireDecode.isValidSingleLine(label, maxBytes: SurfaceBounds.maxLabelBytes),
              let detail = SurfaceWireDecode.optionalString(object["detail"]),
              let rawStatus = object["status"] as? String,
              let status = TimelineStatus(rawValue: rawStatus) else {
            return nil
        }
        if let detail, !SurfaceWireDecode.isValidSingleLine(detail, maxBytes: SurfaceBounds.maxSubtitleBytes) {
            return nil
        }
        return Self(label: label, detail: detail, status: status)
    }
}

struct SurfaceAction: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let label: String
    let style: ActionStyle
    let requiresConfirm: Bool

    enum CodingKeys: String, CodingKey {
        case id
        case label
        case style
        case requiresConfirm = "requires_confirm"
    }

    static func decode(_ object: WireObject) -> Self? {
        guard let id = object["id"] as? String,
              SurfaceWireDecode.isValidID(id),
              let label = object["label"] as? String,
              !label.isEmpty,
              SurfaceWireDecode.isValidSingleLine(label, maxBytes: SurfaceBounds.maxActionLabelBytes),
              let rawStyle = object["style"] as? String,
              let style = ActionStyle(rawValue: rawStyle),
              let requiresConfirm = SurfaceWireDecode.strictBool(object["requires_confirm"]) else {
            return nil
        }
        return Self(id: id, label: label, style: style, requiresConfirm: requiresConfirm)
    }
}

enum SurfaceBlock: Codable, Equatable, Sendable {
    case markdown(text: String)
    case metrics(items: [SurfaceMetric])
    case keyValue(rows: [SurfaceKeyValue])
    case diff(path: String, additions: UInt32, deletions: UInt32, hunk: String)
    case choices(groupID: String, prompt: String, multi: Bool, options: [SurfaceChoice])
    case checklist(groupID: String, items: [SurfaceChecklistItem])
    case timeline(steps: [SurfaceTimelineStep])
    case code(language: String?, text: String)
    case notice(tone: SurfaceTone, text: String)
    case progress(label: String, current: UInt32, total: UInt32)

    private enum VariantKey: String, CodingKey {
        case markdown = "Markdown"
        case metrics = "Metrics"
        case keyValue = "KeyValue"
        case diff = "Diff"
        case choices = "Choices"
        case checklist = "Checklist"
        case timeline = "Timeline"
        case code = "Code"
        case notice = "Notice"
        case progress = "Progress"
    }

    private struct MarkdownPayload: Codable { let text: String }
    private struct MetricsPayload: Codable { let items: [SurfaceMetric] }
    private struct KeyValuePayload: Codable { let rows: [SurfaceKeyValue] }
    private struct DiffPayload: Codable {
        let path: String
        let additions: UInt32
        let deletions: UInt32
        let hunk: String
    }
    private struct ChoicesPayload: Codable {
        let groupID: String
        let prompt: String
        let multi: Bool
        let options: [SurfaceChoice]

        enum CodingKeys: String, CodingKey {
            case groupID = "group_id"
            case prompt
            case multi
            case options
        }
    }
    private struct ChecklistPayload: Codable {
        let groupID: String
        let items: [SurfaceChecklistItem]

        enum CodingKeys: String, CodingKey {
            case groupID = "group_id"
            case items
        }
    }
    private struct TimelinePayload: Codable { let steps: [SurfaceTimelineStep] }
    private struct CodePayload: Codable {
        let language: String?
        let text: String
    }
    private struct NoticePayload: Codable {
        let tone: SurfaceTone
        let text: String
    }
    private struct ProgressPayload: Codable {
        let label: String
        let current: UInt32
        let total: UInt32
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: VariantKey.self)
        guard container.allKeys.count == 1, let key = container.allKeys.first else {
            throw DecodingError.dataCorrupted(
                .init(codingPath: decoder.codingPath, debugDescription: "SurfaceBlock must have exactly one tag")
            )
        }
        switch key {
        case .markdown:
            let p = try container.decode(MarkdownPayload.self, forKey: .markdown)
            self = .markdown(text: p.text)
        case .metrics:
            let p = try container.decode(MetricsPayload.self, forKey: .metrics)
            self = .metrics(items: Array(p.items.prefix(SurfaceBounds.maxMetrics)))
        case .keyValue:
            let p = try container.decode(KeyValuePayload.self, forKey: .keyValue)
            self = .keyValue(rows: Array(p.rows.prefix(SurfaceBounds.maxKeyValueRows)))
        case .diff:
            let p = try container.decode(DiffPayload.self, forKey: .diff)
            self = .diff(path: p.path, additions: p.additions, deletions: p.deletions, hunk: p.hunk)
        case .choices:
            let p = try container.decode(ChoicesPayload.self, forKey: .choices)
            self = .choices(
                groupID: p.groupID,
                prompt: p.prompt,
                multi: p.multi,
                options: Array(p.options.prefix(SurfaceBounds.maxChoices))
            )
        case .checklist:
            let p = try container.decode(ChecklistPayload.self, forKey: .checklist)
            self = .checklist(
                groupID: p.groupID,
                items: Array(p.items.prefix(SurfaceBounds.maxChecklistItems))
            )
        case .timeline:
            let p = try container.decode(TimelinePayload.self, forKey: .timeline)
            self = .timeline(steps: Array(p.steps.prefix(SurfaceBounds.maxTimelineSteps)))
        case .code:
            let p = try container.decode(CodePayload.self, forKey: .code)
            self = .code(language: p.language, text: p.text)
        case .notice:
            let p = try container.decode(NoticePayload.self, forKey: .notice)
            self = .notice(tone: p.tone, text: p.text)
        case .progress:
            let p = try container.decode(ProgressPayload.self, forKey: .progress)
            self = .progress(label: p.label, current: p.current, total: p.total)
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: VariantKey.self)
        switch self {
        case .markdown(let text):
            try container.encode(MarkdownPayload(text: text), forKey: .markdown)
        case .metrics(let items):
            try container.encode(MetricsPayload(items: items), forKey: .metrics)
        case .keyValue(let rows):
            try container.encode(KeyValuePayload(rows: rows), forKey: .keyValue)
        case .diff(let path, let additions, let deletions, let hunk):
            try container.encode(
                DiffPayload(path: path, additions: additions, deletions: deletions, hunk: hunk),
                forKey: .diff
            )
        case .choices(let groupID, let prompt, let multi, let options):
            try container.encode(
                ChoicesPayload(groupID: groupID, prompt: prompt, multi: multi, options: options),
                forKey: .choices
            )
        case .checklist(let groupID, let items):
            try container.encode(ChecklistPayload(groupID: groupID, items: items), forKey: .checklist)
        case .timeline(let steps):
            try container.encode(TimelinePayload(steps: steps), forKey: .timeline)
        case .code(let language, let text):
            try container.encode(CodePayload(language: language, text: text), forKey: .code)
        case .notice(let tone, let text):
            try container.encode(NoticePayload(tone: tone, text: text), forKey: .notice)
        case .progress(let label, let current, let total):
            try container.encode(ProgressPayload(label: label, current: current, total: total), forKey: .progress)
        }
    }

    static func decode(_ object: WireObject) -> Self? {
        guard object.count == 1, let (tag, rawPayload) = object.first,
              let payload = rawPayload as? WireObject else {
            return nil
        }
        switch tag {
        case "Markdown":
            guard let text = payload["text"] as? String,
                  SurfaceWireDecode.isValidMultiLine(text, maxBytes: SurfaceBounds.maxMarkdownBytes) else {
                return nil
            }
            return .markdown(text: text)

        case "Metrics":
            guard let rawItems = payload["items"] as? [Any],
                  !rawItems.isEmpty,
                  rawItems.count <= SurfaceBounds.maxMetrics else {
                return nil
            }
            let items = rawItems.compactMap { ($0 as? WireObject).flatMap(SurfaceMetric.decode) }
            guard !items.isEmpty else { return nil }
            return .metrics(items: items)

        case "KeyValue":
            guard let rawRows = payload["rows"] as? [Any],
                  !rawRows.isEmpty,
                  rawRows.count <= SurfaceBounds.maxKeyValueRows else {
                return nil
            }
            let rows = rawRows.compactMap { ($0 as? WireObject).flatMap(SurfaceKeyValue.decode) }
            guard !rows.isEmpty else { return nil }
            return .keyValue(rows: rows)

        case "Diff":
            guard let path = payload["path"] as? String,
                  !path.isEmpty,
                  SurfaceWireDecode.isValidSingleLine(path, maxBytes: SurfaceBounds.maxSubtitleBytes),
                  let additions: UInt32 = SurfaceWireDecode.integer(payload["additions"]),
                  let deletions: UInt32 = SurfaceWireDecode.integer(payload["deletions"]),
                  let hunk = payload["hunk"] as? String,
                  SurfaceWireDecode.isValidMultiLine(hunk, maxBytes: SurfaceBounds.maxDiffBytes) else {
                return nil
            }
            return .diff(path: path, additions: additions, deletions: deletions, hunk: hunk)

        case "Choices":
            guard let groupID = payload["group_id"] as? String,
                  SurfaceWireDecode.isValidID(groupID),
                  let prompt = payload["prompt"] as? String,
                  SurfaceWireDecode.isValidSingleLine(prompt, maxBytes: SurfaceBounds.maxSubtitleBytes),
                  let multi = SurfaceWireDecode.strictBool(payload["multi"]),
                  let rawOptions = payload["options"] as? [Any],
                  !rawOptions.isEmpty,
                  rawOptions.count <= SurfaceBounds.maxChoices else {
                return nil
            }
            var seen = Set<String>()
            var options: [SurfaceChoice] = []
            for raw in rawOptions {
                guard let obj = raw as? WireObject,
                      let choice = SurfaceChoice.decode(obj),
                      seen.insert(choice.id).inserted else {
                    continue
                }
                options.append(choice)
            }
            guard !options.isEmpty else { return nil }
            return .choices(groupID: groupID, prompt: prompt, multi: multi, options: options)

        case "Checklist":
            guard let groupID = payload["group_id"] as? String,
                  SurfaceWireDecode.isValidID(groupID),
                  let rawItems = payload["items"] as? [Any],
                  !rawItems.isEmpty,
                  rawItems.count <= SurfaceBounds.maxChecklistItems else {
                return nil
            }
            var seen = Set<String>()
            var items: [SurfaceChecklistItem] = []
            for raw in rawItems {
                guard let obj = raw as? WireObject,
                      let item = SurfaceChecklistItem.decode(obj),
                      seen.insert(item.id).inserted else {
                    continue
                }
                items.append(item)
            }
            guard !items.isEmpty else { return nil }
            return .checklist(groupID: groupID, items: items)

        case "Timeline":
            guard let rawSteps = payload["steps"] as? [Any],
                  !rawSteps.isEmpty,
                  rawSteps.count <= SurfaceBounds.maxTimelineSteps else {
                return nil
            }
            let steps = rawSteps.compactMap { ($0 as? WireObject).flatMap(SurfaceTimelineStep.decode) }
            guard !steps.isEmpty else { return nil }
            return .timeline(steps: steps)

        case "Code":
            guard let language = SurfaceWireDecode.optionalString(payload["language"]),
                  let text = payload["text"] as? String,
                  SurfaceWireDecode.isValidMultiLine(text, maxBytes: SurfaceBounds.maxCodeBytes) else {
                return nil
            }
            if let language, !SurfaceWireDecode.isValidSingleLine(language, maxBytes: SurfaceBounds.maxLanguageBytes) {
                return nil
            }
            return .code(language: language, text: text)

        case "Notice":
            guard let rawTone = payload["tone"] as? String,
                  let tone = SurfaceTone(rawValue: rawTone),
                  let text = payload["text"] as? String,
                  !text.isEmpty,
                  SurfaceWireDecode.isValidSingleLine(text, maxBytes: SurfaceBounds.maxTextBytes) else {
                return nil
            }
            return .notice(tone: tone, text: text)

        case "Progress":
            guard let label = payload["label"] as? String,
                  !label.isEmpty,
                  SurfaceWireDecode.isValidSingleLine(label, maxBytes: SurfaceBounds.maxLabelBytes),
                  let current: UInt32 = SurfaceWireDecode.integer(payload["current"]),
                  let total: UInt32 = SurfaceWireDecode.integer(payload["total"]),
                  total > 0,
                  current <= total else {
                return nil
            }
            return .progress(label: label, current: current, total: total)

        default:
            return nil
        }
    }
}

struct SurfaceDoc: Codable, Equatable, Identifiable, Sendable {
    let surfaceID: String
    let rev: UInt64
    let title: String
    let subtitle: String?
    let kind: SurfaceKind
    let blocks: [SurfaceBlock]
    let actions: [SurfaceAction]
    let timestampMS: Int64

    var id: String { surfaceID }

    enum CodingKeys: String, CodingKey {
        case surfaceID = "surface_id"
        case rev
        case title
        case subtitle
        case kind
        case blocks
        case actions
        case timestampMS = "timestamp_ms"
    }

    init(
        surfaceID: String,
        rev: UInt64,
        title: String,
        subtitle: String? = nil,
        kind: SurfaceKind,
        blocks: [SurfaceBlock],
        actions: [SurfaceAction] = [],
        timestampMS: Int64
    ) {
        self.surfaceID = surfaceID
        self.rev = rev
        self.title = title
        self.subtitle = subtitle
        self.kind = kind
        self.blocks = Array(blocks.prefix(SurfaceBounds.maxBlocks))
        self.actions = Array(actions.prefix(SurfaceBounds.maxActions))
        self.timestampMS = timestampMS
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        surfaceID = try container.decode(String.self, forKey: .surfaceID)
        rev = try SurfaceWireDecode.decodeDecimal(container, forKey: .rev)
        title = try container.decode(String.self, forKey: .title)
        subtitle = try container.decodeIfPresent(String.self, forKey: .subtitle)
        kind = try container.decode(SurfaceKind.self, forKey: .kind)
        blocks = Array((try container.decode([SurfaceBlock].self, forKey: .blocks)).prefix(SurfaceBounds.maxBlocks))
        actions = Array((try container.decode([SurfaceAction].self, forKey: .actions)).prefix(SurfaceBounds.maxActions))
        timestampMS = try SurfaceWireDecode.decodeDecimal(container, forKey: .timestampMS)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(surfaceID, forKey: .surfaceID)
        try container.encode(String(rev), forKey: .rev)
        try container.encode(title, forKey: .title)
        try container.encode(subtitle, forKey: .subtitle)
        try container.encode(kind, forKey: .kind)
        try container.encode(blocks, forKey: .blocks)
        try container.encode(actions, forKey: .actions)
        try container.encode(String(timestampMS), forKey: .timestampMS)
    }

    static func decode(_ object: WireObject) -> Self? {
        guard let surfaceID = object["surface_id"] as? String,
              SurfaceWireDecode.isValidID(surfaceID),
              let rev: UInt64 = SurfaceWireDecode.integer(object["rev"]),
              let title = object["title"] as? String,
              !title.isEmpty,
              SurfaceWireDecode.isValidSingleLine(title, maxBytes: SurfaceBounds.maxTitleBytes),
              let subtitle = SurfaceWireDecode.optionalString(object["subtitle"]),
              let rawKind = object["kind"] as? String,
              let kind = SurfaceKind(rawValue: rawKind),
              let rawBlocks = object["blocks"] as? [Any],
              let rawActions = object["actions"] as? [Any],
              let timestampMS: Int64 = SurfaceWireDecode.integer(object["timestamp_ms"]) else {
            return nil
        }
        if let subtitle, !SurfaceWireDecode.isValidSingleLine(subtitle, maxBytes: SurfaceBounds.maxSubtitleBytes) {
            return nil
        }

        // Ignore unknown or malformed blocks safely without crashing or failing the whole document.
        var blocks: [SurfaceBlock] = []
        blocks.reserveCapacity(min(rawBlocks.count, SurfaceBounds.maxBlocks))
        for raw in rawBlocks {
            guard blocks.count < SurfaceBounds.maxBlocks else { break }
            guard let blockObj = raw as? WireObject,
                  let block = SurfaceBlock.decode(blockObj) else {
                continue
            }
            blocks.append(block)
        }

        var seenActionIDs = Set<String>()
        var actions: [SurfaceAction] = []
        actions.reserveCapacity(min(rawActions.count, SurfaceBounds.maxActions))
        for raw in rawActions {
            guard actions.count < SurfaceBounds.maxActions else { break }
            guard let actionObj = raw as? WireObject,
                  let action = SurfaceAction.decode(actionObj),
                  seenActionIDs.insert(action.id).inserted else {
                continue
            }
            actions.append(action)
        }

        return Self(
            surfaceID: surfaceID,
            rev: rev,
            title: title,
            subtitle: subtitle,
            kind: kind,
            blocks: blocks,
            actions: actions,
            timestampMS: timestampMS
        )
    }

    func initialChecklistSelections() -> [String: Set<String>] {
        var result: [String: Set<String>] = [:]
        for block in blocks {
            if case let .checklist(groupID, items) = block {
                result[groupID] = Set(items.filter(\.checked).map(\.id))
            }
        }
        return result
    }

    func collectSelectedIDs(
        choices: [String: Set<String>],
        checked: [String: Set<String>]
    ) -> [String] {
        var seen = Set<String>()
        var ordered: [String] = []
        for block in blocks {
            switch block {
            case let .choices(groupID, _, _, options):
                let chosen = choices[groupID] ?? []
                for option in options where chosen.contains(option.id) {
                    if ordered.count < SurfaceBounds.maxSelectedIDs, seen.insert(option.id).inserted {
                        ordered.append(option.id)
                    }
                }
            case let .checklist(groupID, items):
                let selected = checked[groupID] ?? []
                for item in items where selected.contains(item.id) {
                    if ordered.count < SurfaceBounds.maxSelectedIDs, seen.insert(item.id).inserted {
                        ordered.append(item.id)
                    }
                }
            default:
                break
            }
        }
        return ordered
    }
}

struct SurfaceInteraction: Codable, Equatable, Sendable {
    let commandID: [UInt8]
    let surfaceID: String
    let rev: UInt64
    let actionID: String
    let selectedIDs: [String]
    let note: String?

    enum CodingKeys: String, CodingKey {
        case commandID = "command_id"
        case surfaceID = "surface_id"
        case rev
        case actionID = "action_id"
        case selectedIDs = "selected_ids"
        case note
    }

    init(
        commandID: [UInt8],
        surfaceID: String,
        rev: UInt64,
        actionID: String,
        selectedIDs: [String] = [],
        note: String? = nil
    ) {
        self.commandID = commandID
        self.surfaceID = surfaceID
        self.rev = rev
        self.actionID = actionID
        self.selectedIDs = selectedIDs
        self.note = note
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        commandID = try container.decode([UInt8].self, forKey: .commandID)
        surfaceID = try container.decode(String.self, forKey: .surfaceID)
        rev = try SurfaceWireDecode.decodeDecimal(container, forKey: .rev)
        actionID = try container.decode(String.self, forKey: .actionID)
        selectedIDs = try container.decode([String].self, forKey: .selectedIDs)
        note = try container.decodeIfPresent(String.self, forKey: .note)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(commandID, forKey: .commandID)
        try container.encode(surfaceID, forKey: .surfaceID)
        try container.encode(String(rev), forKey: .rev)
        try container.encode(actionID, forKey: .actionID)
        try container.encode(selectedIDs, forKey: .selectedIDs)
        try container.encode(note, forKey: .note)
    }

    static func isValidID(_ id: String) -> Bool {
        SurfaceWireDecode.isValidID(id)
    }

    var isValid: Bool {
        commandID.count == 16
            && Self.isValidID(surfaceID)
            && Self.isValidID(actionID)
            && selectedIDs.count <= SurfaceBounds.maxSelectedIDs
            && selectedIDs.allSatisfy(Self.isValidID)
            && (note.map { SurfaceWireDecode.isValidMultiLine($0, maxBytes: SurfaceBounds.maxNoteBytes) } ?? true)
    }

    var wireBody: WireObject {
        [
            "Surface": [
                "Interact": [
                    "command_id": commandID,
                    "surface_id": surfaceID,
                    "rev": String(rev),
                    "action_id": actionID,
                    "selected_ids": selectedIDs,
                    "note": note.map { $0 as Any } ?? NSNull()
                ] as WireObject
            ] as WireObject
        ]
    }
}

enum SurfaceEvent: Equatable, Sendable {
    case update(SurfaceDoc)
    case dismiss(surfaceID: String)

    static func decode(_ payload: Any) -> Self? {
        guard let ext = payload as? WireObject, ext.count == 1 else {
            return nil
        }
        if let docObject = ext["Update"] as? WireObject,
           let doc = SurfaceDoc.decode(docObject) {
            return .update(doc)
        }
        if let dismissObject = ext["Dismiss"] as? WireObject,
           let surfaceID = dismissObject["surface_id"] as? String,
           SurfaceWireDecode.isValidID(surfaceID) {
            return .dismiss(surfaceID: surfaceID)
        }
        return nil
    }
}
