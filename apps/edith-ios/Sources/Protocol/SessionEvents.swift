import CryptoKit
import Foundation

enum RelayFailure: Error {
    case malformed, denied, disconnected, invalidGate
}

typealias WireObject = [String: Any]

// Rust emits JSON numbers through 2^53 - 1 and decimal strings beyond it.
private func integer<T: FixedWidthInteger>(_ value: Any?) throws -> T {
    if let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() {
        throw RelayFailure.malformed
    }
    if let text = (value as? String) ?? (value as? NSNumber)?.stringValue,
       let number = T(text) { return number }
    throw RelayFailure.malformed
}

struct SessionEnvelope {
    let id: String
    let epoch: UInt64
    let sequence: UInt64
    let body: Any

    static func decode(_ frame: Data) throws -> Self? {
        let json = try MobileFFI.decodeEnvelope(frame)
        let value = try JSONSerialization.jsonObject(with: json, options: .fragmentsAllowed)
        if value is NSNull { return nil }
        guard let object = value as? WireObject, let id = object["session_id"] as? String,
              let body = object["body"] else { throw RelayFailure.malformed }
        return try Self(id: id, epoch: integer(object["session_epoch"]),
                        sequence: integer(object["seq"]), body: body)
    }

    func encode() throws -> Data {
        try MobileFFI.encodeEnvelope(JSONSerialization.data(withJSONObject: [
            "session_id": id, "session_epoch": String(epoch), "seq": String(sequence),
            "timestamp_ms": String(Int64(Date.now.timeIntervalSince1970 * 1000)), "body": body
        ] as WireObject))
    }

    static func randomID() -> [UInt8] {
        SymmetricKey(size: .bits128).withUnsafeBytes { Array($0) }
    }

    static func control(_ name: String, _ arguments: WireObject = [:]) -> WireObject {
        var payload = arguments
        payload["command_id"] = randomID()
        return ["Control": [name: payload]]
    }
}

enum GateChoice: Equatable {
    case approve, deny, reply(String)

    var wireValue: Any {
        switch self {
        case .approve: "Approve"
        case .deny: "Deny"
        case let .reply(text): ["Reply": text]
        }
    }
}

struct SessionGate: Identifiable, Equatable {
    let id: String
    let bootEpoch: UInt64
    let digest: [UInt8]
    let expiryMS: Int64
    let kind: String
    let summary: String
    let repo: String?
    let taint: String
    var submitted = false

    var expiresAt: Date { Date(timeIntervalSince1970: TimeInterval(expiryMS) / 1000) }

    var parsedSummary: (prefix: String?, body: String) {
        let cleaned = summary.replacingOccurrences(of: "\u{FFFD}", with: "\n")
        guard let range = cleaned.range(of: " · ") else { return (nil, cleaned) }
        let rawPrefix = cleaned[..<range.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
        let rawBody = cleaned[range.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawPrefix.isEmpty, rawPrefix.count <= 32, !rawPrefix.contains("\n"), !rawBody.isEmpty else {
            return (nil, cleaned)
        }
        return (rawPrefix, rawBody)
    }

    /// Clean single/two-line headline for compact cards: preserves literal shell commands
    /// (never stripping `>` redirections) while removing replacement characters and
    /// markdown quote/bold artifacts from prose headlines.
    var displayHeadline: String {
        let body = parsedSummary.body
        guard !bodyIsCode else { return Self.sanitizeRawSummary(body) }
        return Self.cleanProseHeadline(body)
    }

    static func sanitizeRawSummary(_ raw: String) -> String {
        raw
            .replacingOccurrences(of: "\u{FFFD}", with: " ")
            .replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\t", with: " ")
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func cleanProseHeadline(_ raw: String) -> String {
        var text = sanitizeRawSummary(raw)
        while text.hasPrefix("> ") {
            text = String(text.dropFirst(2)).trimmingCharacters(in: .whitespaces)
        }
        text = text.replacingOccurrences(of: ": > ", with: ": ")
        text = text.replacingOccurrences(of: ":> ", with: ": ")
        text = text.replacingOccurrences(of: "**", with: "")
        return text
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var displayKindTitle: String {
        if kind == "ClearTaint" { return "Clear untrusted input" }
        if kind == "Question" { return "Question" }
        if parsedSummary.prefix?.caseInsensitiveCompare("Stop") == .orderedSame {
            return "Agent response"
        }
        return "Permission request"
    }

    var toolBadge: String? {
        guard let prefix = parsedSummary.prefix,
              prefix.caseInsensitiveCompare("Stop") != .orderedSame else { return nil }
        return prefix
    }

    var bodyIsCode: Bool {
        let codePrefixes: Set<String> = ["bash", "shell", "terminal", "exec", "command", "run_command"]
        if let prefix = parsedSummary.prefix?.lowercased(), codePrefixes.contains(prefix) {
            return true
        }
        return parsedSummary.body.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("$ ")
    }

    var shortRepoName: String? {
        guard let repo = repo?.trimmingCharacters(in: .whitespacesAndNewlines), !repo.isEmpty else {
            return nil
        }
        let last = URL(fileURLWithPath: repo).lastPathComponent
        return (!last.isEmpty && last != "/") ? last : repo
    }

    init(_ object: WireObject) throws {
        guard let gateID = object["gate_id"] as? String,
              let bytes = object["operation_digest"] as? [UInt8], bytes.count == 32,
              let kind = object["kind"] as? String, let summary = object["summary"] as? String,
              let taint = object["taint"] as? String else { throw RelayFailure.malformed }
        id = gateID
        bootEpoch = try integer(object["boot_epoch"])
        digest = bytes
        expiryMS = try integer(object["expires_at_ms"])
        self.kind = kind
        self.summary = summary
        self.taint = taint
        repo = object["repo"] as? String
    }

    func signedControl(_ choice: GateChoice, sessionID: String, epoch: UInt64,
                       binding: HostBinding, key: P256.Signing.PrivateKey) throws -> WireObject {
        guard !submitted, expiresAt > .now, !summary.isEmpty else { throw RelayFailure.invalidGate }
        switch choice {
        case .approve where kind == "Question": throw RelayFailure.invalidGate
        case .reply(let text) where kind != "Question" || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty:
            throw RelayFailure.invalidGate
        default: break
        }
        let context: WireObject = [
            "host_ed25519_pub": Array(binding.hostEd25519), "boot_epoch": String(bootEpoch),
            "session_id": sessionID, "session_epoch": String(epoch)
        ]
        var signature: WireObject = ["alg": "EcdsaP256", "bytes": [UInt8](repeating: 0, count: 64)]
        var decision: WireObject = [
            "gate_id": id, "operation_digest": digest, "decision": choice.wireValue,
            "gate_expires_at_ms": String(expiryMS), "repo": repo as Any,
            "device_id": Array(binding.deviceBytes), "nonce": SessionEnvelope.randomID(),
            "signature": signature
        ]
        let bytes = try MobileFFI.gateSigningBytes(
            context: JSONSerialization.data(withJSONObject: context),
            decision: JSONSerialization.data(withJSONObject: decision))
        let raw = try key.signature(for: bytes).rawRepresentation
        signature["bytes"] = Array(try MobileFFI.normalizeP256LowS(raw))
        decision["signature"] = signature
        return SessionEnvelope.control(kind == "ClearTaint" ? "ClearTaint" : "Decide", ["decision": decision])
    }
}

enum TranscriptRole: String, Equatable, Sendable {
    case user = "User"
    case assistant = "Assistant"
    case toolUse = "ToolUse"
    case toolResult = "ToolResult"
    case thinking = "Thinking"
    case diff = "Diff"
    case system = "System"
}

struct TranscriptItem: Identifiable, Equatable, Sendable {
    let id: String
    let role: TranscriptRole
    let title: String?
    let body: String
    let isError: Bool
    let timestampMS: Int64

    init(
        id: String,
        role: TranscriptRole,
        title: String? = nil,
        body: String,
        isError: Bool = false,
        timestampMS: Int64
    ) {
        self.id = id
        self.role = role
        self.title = title
        self.body = body
        self.isError = isError
        self.timestampMS = timestampMS
    }

    static func decode(_ object: WireObject) -> Self? {
        guard let rawID = object["id"] as? String, !rawID.isEmpty,
              let rawRole = object["role"] as? String,
              let role = TranscriptRole(rawValue: rawRole),
              let body = object["body"] as? String,
              let timestampMS: Int64 = try? integer(object["timestamp_ms"]),
              let isError = strictBool(object["is_error"]) else {
            return nil
        }
        let title: String?
        if let rawTitle = object["title"] as? String {
            let trimmed = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
            title = trimmed.isEmpty ? nil : trimmed
        } else if object["title"] == nil || object["title"] is NSNull {
            title = nil
        } else {
            return nil
        }
        return Self(id: rawID, role: role, title: title, body: body, isError: isError, timestampMS: timestampMS)
    }

    private static func strictBool(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber,
              CFGetTypeID(number) == CFBooleanGetTypeID() else {
            return nil
        }
        return number.boolValue
    }
}

struct LiveSessionActivity: Equatable, Sendable {
    static let allowedPhases: Set<String> = [
        "generating", "thinking", "running_tool", "responding", "waiting", "idle",
    ]

    let phase: String
    let detail: String?
    let tool: String?
    let sinceMS: Int64
    let latestFeed: String?
    var macFocused: Bool = false

    var isWorking: Bool {
        switch phase.lowercased() {
        case "working", "running", "generating", "thinking", "running_tool", "responding":
            true
        default:
            false
        }
    }

    var displayLabel: String {
        if let detail, !detail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return detail
        }
        switch phase.lowercased() {
        case "running_tool":
            return tool.map { "Running \($0)…" } ?? "Running tool…"
        case "generating":
            return "Generating…"
        case "responding":
            return "Responding…"
        case "waiting":
            return "Waiting for you"
        default:
            return "Thinking…"
        }
    }

    static func decode(_ object: WireObject) -> Self? {
        let rawPhase = (object["phase"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? "idle"
        let phase = allowedPhases.contains(rawPhase) ? rawPhase : "idle"
        let clean: (String?, Int) -> String? = { raw, maxLen in
            guard let text = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
            let filtered = text.unicodeScalars.filter { !TerminalSanitizer.isUnsafe($0) }
            let str = String(String.UnicodeScalarView(filtered)).trimmingCharacters(in: .whitespacesAndNewlines)
            return str.isEmpty ? nil : String(str.prefix(maxLen))
        }
        let sinceMS: Int64
        if let s = object["sinceMs"] as? NSNumber, CFGetTypeID(s) != CFBooleanGetTypeID() {
            sinceMS = s.int64Value
        } else if let str = object["sinceMs"] as? String, let parsed = Int64(str) {
            sinceMS = parsed
        } else {
            sinceMS = Int64(Date.now.timeIntervalSince1970 * 1000)
        }
        return Self(
            phase: phase,
            detail: clean(object["detail"] as? String, 160),
            tool: clean(object["tool"] as? String, 64),
            sinceMS: sinceMS,
            latestFeed: clean(object["latestFeed"] as? String, 240),
            macFocused: (object["macFocused"] as? Bool) ?? false
        )
    }
}

struct FleetFeedEvent: Identifiable, Equatable, Sendable {
    let id: String
    let sessionID: String
    let sessionEpoch: UInt64
    let sessionLabel: String
    let repo: String?
    let phase: String
    let text: String
    let timestampMS: Int64
}

struct LiveSession: Identifiable {
    static let maxTranscriptItems = 200
    static let maxSurfaces = SurfaceBounds.maxSurfacesPerSession
    static let operatorSteerPrefix = "[Operator steering via Engram]: "
    private static let steerDedupWindowMS: Int64 = 120_000

    private static func normalizedSteerBody(_ text: String) -> String {
        let stripped = text.hasPrefix(operatorSteerPrefix)
            ? String(text.dropFirst(operatorSteerPrefix.count))
            : text
        return stripped.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    struct Entry: Identifiable {
        /// `terminal` is raw PTY output: sanitized plain text, never Markdown.
        enum Kind { case text, diff, resolution, terminal }
        let id: UInt64
        let kind: Kind
        let text: String
    }

    let id: String
    let epoch: UInt64
    var tier: String?
    var status: String?
    var label: String?
    var repo: String?
    var readOnly = false
    var readOnlyReason: String?
    var lastSequence: UInt64?
    var output: [Entry] = []
    var transcript: [TranscriptItem] = []
    var transcriptCursor: UInt64 = 0
    var liveActivity: LiveSessionActivity?
    var surfaces: [SurfaceDoc] = []
    var screen = TerminalScreen()
    var gates: [SessionGate] = []
    var taint = ""
    var awaitingSnapshot = false
    /// Device caps the host reported in this session's descriptor.
    var reportedCaps: Int?
    /// Sequence of the envelope that carried `reportedCaps`.
    var reportedCapsSequence: UInt64?

    var displayTitle: String {
        if let label, !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return label
        }
        return id
    }

    var resumeBody: WireObject {
        ["ResumeFrom": ["session_epoch": String(epoch), "last_seq": String(lastSequence ?? 0),
                        "display_profile": "RichMobile"]]
    }

    var tierName: String {
        switch tier {
        case "NativeRpc": "Live control"
        case "LivePty": "Live terminal"
        case "ObservedHook": "Observed + hook"
        default: "Session"
        }
    }

    var statusText: String {
        switch status {
        case "WaitingPermission": "Needs permission"
        case "WaitingQuestion": "Needs an answer"
        default: status ?? "Status unknown"
        }
    }

    /// Uses explicit daemon `\u{1e}edith-activity:` state when available, falling back
    /// honestly to the newest transcript entry or `status == "Running"`.
    var effectiveActivity: LiveSessionActivity? {
        if let liveActivity {
            if liveActivity.isWorking || liveActivity.latestFeed != nil || liveActivity.detail != nil {
                return liveActivity
            }
        }
        if let last = transcript.last {
            switch last.role {
            case .toolUse:
                return LiveSessionActivity(
                    phase: status == "Running" ? "running_tool" : "idle",
                    detail: last.title.map { "Running \($0)…" } ?? "Running tool…",
                    tool: last.title,
                    sinceMS: last.timestampMS,
                    latestFeed: last.title ?? last.body.split(separator: "\n").first.map(String.init)
                )
            case .thinking:
                if status == "Running" {
                    return LiveSessionActivity(
                        phase: "thinking",
                        detail: "Thinking…",
                        tool: nil,
                        sinceMS: last.timestampMS,
                        latestFeed: "Thinking…"
                    )
                }
            case .assistant:
                let snippet = last.body
                    .split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: true)
                    .first
                    .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
                if status == "Running" {
                    return LiveSessionActivity(
                        phase: "responding",
                        detail: snippet.map { String($0.prefix(120)) } ?? "Responding…",
                        tool: nil,
                        sinceMS: last.timestampMS,
                        latestFeed: snippet.map { String($0.prefix(200)) }
                    )
                }
                if let snippet, !snippet.isEmpty {
                    return LiveSessionActivity(
                        phase: "idle",
                        detail: nil,
                        tool: nil,
                        sinceMS: last.timestampMS,
                        latestFeed: String(snippet.prefix(200))
                    )
                }
            default:
                break
            }
        }
        if status == "Running" {
            return LiveSessionActivity(
                phase: "thinking",
                detail: "Working…",
                tool: nil,
                sinceMS: Int64(Date.now.timeIntervalSince1970 * 1000),
                latestFeed: nil
            )
        }
        return nil
    }

    private mutating func append(_ text: String, kind: Entry.Kind, sequence: UInt64) {
        output.append(Entry(id: sequence, kind: kind, text: text))
        // Bound both the number and size of rendered rows on long-lived sessions.
        var bytes = 0
        for index in output.indices.reversed() {
            bytes += output[index].text.utf8.count
            if bytes > 512 * 1024 || output.count - index > 256 {
                output.removeFirst(index + 1)
                break
            }
        }
    }

    /// Raw PTY bytes as display text: escape sequences and controls are
    /// dropped (newlines and tabs kept), BiDi overrides neutralized.
    static func plainTerminalText(_ bytes: [UInt8]) -> String {
        let decoded = String(decoding: bytes, as: UTF8.self)
        var scalars = String.UnicodeScalarView()
        var escape = false
        var csi = false
        var string = false // OSC, DCS, APC, PM and SOS bodies run until BEL or ST.
        for scalar in decoded.unicodeScalars {
            let value = scalar.value
            if string {
                if value == 0x07 { string = false }
                else if value == 0x1b { string = false; escape = true }
                continue
            }
            if csi {
                if (0x40...0x7e).contains(value) { csi = false; escape = false }
                continue
            }
            if escape {
                escape = false
                if value == 0x5b { csi = true }
                else if [0x5d, 0x50, 0x5f, 0x5e, 0x58].contains(value) { string = true }
                continue
            }
            if value == 0x1b { escape = true; continue }
            if value == 0x0a || value == 0x09 { scalars.append(scalar); continue }
            if TerminalSanitizer.isUnsafe(scalar) { continue }
            scalars.append(scalar)
        }
        return String(scalars)
    }

    /// Returns a recovery command only if the screen needs a fresh base.
    mutating func apply(_ envelope: SessionEnvelope) throws -> WireObject? {
        guard id == envelope.id, epoch == envelope.epoch else { throw RelayFailure.malformed }
        let seq = envelope.sequence
        if let lastSequence, seq <= lastSequence { return nil }
        lastSequence = seq
        guard let body = envelope.body as? WireObject else { return nil }
        if let ext = body["Terminal"] {
            // Styling is best-effort: a bad frame never corrupts text or
            // forces a snapshot.
            switch try? TerminalExtDecoder.decode(ext) {
            case .style(let style): screen.apply(style: style)
            case .scrollbackPage(let page): screen.merge(page: page)
            case nil: break
            }
            return nil
        }
        if let transcriptExt = body["Transcript"] {
            applyTranscript(transcriptExt)
            return nil
        }
        if let surfaceExt = body["Surface"] {
            applySurface(surfaceExt)
            return nil
        }
        guard let event = body["Event"] as? WireObject else { return nil }
        if let update = event["Status"] as? WireObject {
            tier = update["tier"] as? String
            status = update["status"] as? String
            if status == "Exited" { gates.removeAll() }
        } else if let payload = event["Output"] as? WireObject {
            if let text = payload["Text"] as? String {
                let prefix = "\u{1e}edith-session:"
                if text.hasPrefix(prefix),
                   let data = text.dropFirst(prefix.count).data(using: .utf8),
                   let meta = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                    if let name = meta["label"] as? String, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        label = name
                    }
                    if let rawRepo = meta["repo"] as? String {
                        let trimmed = rawRepo.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmed.isEmpty {
                            let last = URL(fileURLWithPath: trimmed).lastPathComponent
                            let cleaned = (!last.isEmpty && last != "/") ? last : trimmed
                            let sanitized = cleaned.unicodeScalars.filter { !TerminalSanitizer.isUnsafe($0) }
                            let finalRepo = String(String.UnicodeScalarView(sanitized))
                            repo = finalRepo.isEmpty ? nil : finalRepo
                        }
                    }
                    if let ro = meta["readOnly"] as? Bool {
                        readOnly = ro
                    }
                    if let reason = meta["readOnlyReason"] as? String {
                        let cleaned = reason.trimmingCharacters(in: .whitespacesAndNewlines)
                        readOnlyReason = cleaned.isEmpty ? nil : String(cleaned.prefix(160))
                    } else if !readOnly {
                        readOnlyReason = nil
                    }
                    if let caps = meta["caps"] as? NSNumber, CFGetTypeID(caps) != CFBooleanGetTypeID(),
                       let mask = Int(exactly: caps), DeviceCapabilities.isValidReported(mask) {
                        reportedCaps = mask
                        reportedCapsSequence = seq
                    }
                } else if text.hasPrefix("\u{1e}edith-activity:") {
                    let prefix = "\u{1e}edith-activity:"
                    if let data = text.dropFirst(prefix.count).data(using: .utf8),
                       let obj = (try? JSONSerialization.jsonObject(with: data)) as? WireObject,
                       let parsed = LiveSessionActivity.decode(obj) {
                        liveActivity = parsed
                    }
                } else if text.hasPrefix("\u{1e}\u{1e}") {
                    append(String(text.dropFirst()), kind: .text, sequence: seq)
                } else if text.hasPrefix("\u{1e}") {
                    // Single record separator introduces control records (including future or malformed ones).
                } else {
                    append(text, kind: .text, sequence: seq)
                }
            } else if let diff = payload["Diff"] as? String {
                append(diff, kind: .diff, sequence: seq)
            } else if let bytes = payload["PtyChunk"] as? [UInt8] {
                append(Self.plainTerminalText(bytes), kind: .terminal, sequence: seq)
            } else {
                // A single-session bridge can emit a patch before its first Status.
                if tier == nil { tier = "LivePty" }
                do {
                    let previous = screen.revision
                    if let patch = payload["TerminalPatch"] as? WireObject {
                        try screen.apply(patch: patch)
                    } else if let chunk = payload["SnapshotChunk"] as? WireObject {
                        try screen.append(chunk: chunk)
                    }
                    if previous != screen.revision { awaitingSnapshot = false }
                } catch {
                    if !awaitingSnapshot {
                        awaitingSnapshot = true
                        return SessionEnvelope.control("RequestSnapshot")
                    }
                }
            }
        } else if let object = event["DecisionGate"] as? WireObject {
            let gate = try SessionGate(object)
            gates.removeAll { $0.expiresAt <= .now }
            if let existing = gates.first(where: { $0.id == gate.id }) {
                var original = existing
                original.submitted = false
                guard original == gate else { throw RelayFailure.invalidGate }
            } else if gate.expiresAt > .now {
                guard gates.count < 128 else { throw RelayFailure.malformed }
                gates.append(gate)
            }
        } else if let resolved = event["GateResolved"] as? WireObject,
                  let gateID = resolved["gate_id"] as? String {
            gates.removeAll { $0.id == gateID }
            let choice = (resolved["decision"] as? String) ?? "Reply"
            append("Host confirmed · \(choice)", kind: .resolution, sequence: seq)
        } else if let flags = event["TaintChanged"] as? String {
            taint = flags
        }
        return nil
    }

    mutating func appendLocalSteer(
        _ text: String,
        commandID: String,
        timestampMS: Int64 = Int64(Date.now.timeIntervalSince1970 * 1000)
    ) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !commandID.isEmpty else { return }
        let localID = "steer-\(commandID)"
        let item = TranscriptItem(
            id: localID,
            role: .user,
            title: nil,
            body: trimmed,
            isError: false,
            timestampMS: timestampMS
        )
        if let existingIndex = transcript.firstIndex(where: { $0.id == localID }) {
            transcript[existingIndex] = item
        } else {
            transcript.append(item)
        }
        transcript = transcript.enumerated()
            .sorted { lhs, rhs in
                if lhs.element.timestampMS != rhs.element.timestampMS {
                    return lhs.element.timestampMS < rhs.element.timestampMS
                }
                return lhs.offset < rhs.offset
            }
            .map(\.element)
        if transcript.count > Self.maxTranscriptItems {
            transcript.removeFirst(transcript.count - Self.maxTranscriptItems)
        }
    }

    mutating func updateLocalSteerStatus(
        commandID: String,
        body: String,
        title: String? = nil,
        isError: Bool = false,
        timestampMS: Int64 = Int64(Date.now.timeIntervalSince1970 * 1000)
    ) {
        let trimmed = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !commandID.isEmpty else { return }
        let statusID = "steer-status-\(commandID)"
        let item = TranscriptItem(
            id: statusID,
            role: .system,
            title: title,
            body: trimmed,
            isError: isError,
            timestampMS: timestampMS
        )
        if let existingIndex = transcript.firstIndex(where: { $0.id == statusID }) {
            transcript[existingIndex] = item
        } else {
            transcript.append(item)
        }
        transcript = transcript.enumerated()
            .sorted { lhs, rhs in
                if lhs.element.timestampMS != rhs.element.timestampMS {
                    return lhs.element.timestampMS < rhs.element.timestampMS
                }
                return lhs.offset < rhs.offset
            }
            .map(\.element)
        if transcript.count > Self.maxTranscriptItems {
            transcript.removeFirst(transcript.count - Self.maxTranscriptItems)
        }
    }

    private mutating func applyTranscript(_ payload: Any) {
        guard let ext = payload as? WireObject,
              let batch = ext["Batch"] as? WireObject,
              let cursor: UInt64 = try? integer(batch["cursor"]),
              let rawEntries = batch["entries"] as? [Any] else {
            return
        }
        var decoded: [TranscriptItem] = []
        decoded.reserveCapacity(rawEntries.count)
        for raw in rawEntries {
            guard let object = raw as? WireObject,
                  let item = TranscriptItem.decode(object) else {
                continue
            }
            decoded.append(item)
        }
        if !rawEntries.isEmpty && decoded.isEmpty {
            return
        }
        for item in decoded {
            if let existingIndex = transcript.firstIndex(where: { $0.id == item.id }) {
                transcript[existingIndex] = item
            } else {
                transcript.append(item)
            }
        }
        // When a real provider User turn arrives matching a temporary steer-* echo
        // within 120s (measured from either initial send or latest Send now status),
        // remove the temporary steer-* and paired steer-status-* entries.
        var statusTimestamps: [String: Int64] = [:]
        for existing in transcript where existing.id.hasPrefix("steer-status-") {
            statusTimestamps[String(existing.id.dropFirst("steer-status-".count))] = existing.timestampMS
        }
        var matchedSteerSuffixes = Set<String>()
        for item in decoded where item.role == .user && !item.id.hasPrefix("steer-") {
            let incomingBody = Self.normalizedSteerBody(item.body)
            guard !incomingBody.isEmpty else { continue }
            for existing in transcript where existing.role == .user && existing.id.hasPrefix("steer-") {
                let suffix = String(existing.id.dropFirst("steer-".count))
                let deltaInitial = abs(item.timestampMS.subtractingReportingOverflow(existing.timestampMS).partialValue)
                let deltaStatus = statusTimestamps[suffix].map {
                    abs(item.timestampMS.subtractingReportingOverflow($0).partialValue)
                } ?? Int64.max
                if min(deltaInitial, deltaStatus) <= Self.steerDedupWindowMS
                    && Self.normalizedSteerBody(existing.body) == incomingBody {
                    matchedSteerSuffixes.insert(suffix)
                }
            }
        }
        if !matchedSteerSuffixes.isEmpty {
            transcript.removeAll { entry in
                if entry.id.hasPrefix("steer-status-") {
                    let suffix = String(entry.id.dropFirst("steer-status-".count))
                    return matchedSteerSuffixes.contains(suffix)
                }
                if entry.id.hasPrefix("steer-") {
                    let suffix = String(entry.id.dropFirst("steer-".count))
                    return matchedSteerSuffixes.contains(suffix)
                }
                return false
            }
        }
        transcript = transcript.enumerated()
            .sorted { lhs, rhs in
                if lhs.element.timestampMS != rhs.element.timestampMS {
                    return lhs.element.timestampMS < rhs.element.timestampMS
                }
                return lhs.offset < rhs.offset
            }
            .map(\.element)
        if transcript.count > Self.maxTranscriptItems {
            transcript.removeFirst(transcript.count - Self.maxTranscriptItems)
        }
        if cursor > transcriptCursor {
            transcriptCursor = cursor
        }
    }

    private mutating func applySurface(_ payload: Any) {
        guard let event = SurfaceEvent.decode(payload) else { return }
        switch event {
        case .update(let doc):
            if let existingIndex = surfaces.firstIndex(where: { $0.surfaceID == doc.surfaceID }) {
                guard doc.rev >= surfaces[existingIndex].rev else { return }
                surfaces[existingIndex] = doc
            } else {
                surfaces.append(doc)
                if surfaces.count > Self.maxSurfaces,
                   let oldestIndex = surfaces.indices.min(by: { surfaces[$0].timestampMS < surfaces[$1].timestampMS }) {
                    surfaces.remove(at: oldestIndex)
                }
            }
        case .dismiss(let surfaceID):
            surfaces.removeAll { $0.surfaceID == surfaceID }
        }
    }
}
