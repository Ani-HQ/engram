import Foundation

enum SuperAgentConfidence: Equatable, Sendable {
    case high
    case medium
}

enum SuperAgentIntent: Equatable {
    case summary(headline: String, lines: [String], workingCount: Int, waitingCount: Int)
    case steer(session: LiveSession, prompt: String, confidence: SuperAgentConfidence)
    case decideGate(session: LiveSession, gate: SessionGate, approve: Bool)
    case ambiguous(prompt: String, message: String, candidates: [LiveSession])
    case empty(message: String)

    static func == (lhs: Self, rhs: Self) -> Bool {
        func sameSession(_ a: LiveSession, _ b: LiveSession) -> Bool {
            a.id == b.id
                && a.epoch == b.epoch
                && a.lastSequence == b.lastSequence
                && a.gates == b.gates
                && a.liveActivity == b.liveActivity
        }
        switch (lhs, rhs) {
        case (.summary(let lh, let ll, let lw, let lp), .summary(let rh, let rl, let rw, let rp)):
            return lh == rh && ll == rl && lw == rw && lp == rp
        case (.steer(let ls, let lp, let lc), .steer(let rs, let rp, let rc)):
            return sameSession(ls, rs) && lp == rp && lc == rc
        case (.decideGate(let ls, let lg, let la), .decideGate(let rs, let rg, let ra)):
            return sameSession(ls, rs) && lg == rg && la == ra
        case (.ambiguous(let lp, let lm, let lc), .ambiguous(let rp, let rm, let rc)):
            return lp == rp && lm == rm && lc.count == rc.count && zip(lc, rc).allSatisfy(sameSession)
        case (.empty(let lm), .empty(let rm)):
            return lm == rm
        default:
            return false
        }
    }
}

/// Pure, unit-tested multi-agent intent resolver matching daemon & Web routing semantics.
/// Never bypasses cryptographic gate signing: `.decideGate` returns the exact `SessionGate`
/// for confirmation through `EdithRelaySession.send(.decide(...))`.
enum SuperAgentRouter {
    private static let runtimeAliases: [(canonical: String, aliases: [String])] = [
        ("antigravity", ["antigravity", "agy", "anti gravity"]),
        ("claude-desktop", ["claude desktop"]),
        ("claude-code", ["claude code", "claude"]),
        ("codex", ["codex"]),
        ("chatgpt", ["chatgpt", "gpt"]),
        ("cursor", ["cursor app", "cursor desktop", "cursor"]),
        ("cursor-agent", ["cursor-agent", "cursor agent"]),
        ("gemini", ["gemini cli", "gemini"]),
    ]

    static func route(
        _ rawPrompt: String,
        sessions: [LiveSession],
        liveFeed: [FleetFeedEvent] = []
    ) -> SuperAgentIntent {
        let cleaned = rawPrompt
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        guard !cleaned.isEmpty else {
            return .empty(message: "Ask what’s running, approve a request, or tell an agent what to do.")
        }

        let lower = cleaned.lowercased()
        if isSummaryQuery(lower) {
            return buildSummary(sessions: sessions, liveFeed: liveFeed)
        }

        if let (approve, verb) = detectGateAction(lower) {
            let rest = String(lower.dropFirst(verb.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            let (wantedRT, _) = detectRuntimeAndPrompt(rest)
            let pendingGates: [(LiveSession, SessionGate)] = sessions.flatMap { session in
                session.gates
                    .filter { !$0.submitted && $0.expiresAt > .now }
                    .map { (session, $0) }
            }
            let hit = pendingGates.first { session, gate in
                if let wantedRT {
                    return runtimeMatches(session, wanted: wantedRT)
                }
                return rest.isEmpty
                    || rest == "it"
                    || rest == "this"
                    || session.displayTitle.lowercased().contains(rest)
                    || gate.summary.lowercased().contains(rest)
            }
            if let hit {
                return .decideGate(session: hit.0, gate: hit.1, approve: approve)
            }
            return .empty(message: "No matching pending approval right now.")
        }

        guard !sessions.isEmpty else {
            return .empty(message: "Connect your Mac to steer live sessions.")
        }

        let (wantedRT, extracted) = detectRuntimeAndPrompt(cleaned)
        let finalPrompt = extracted.isEmpty ? cleaned : extracted

        if let wantedRT {
            let matches = sessions.filter { runtimeMatches($0, wanted: wantedRT) }
            if matches.count == 1 {
                return .steer(session: matches[0], prompt: finalPrompt, confidence: .high)
            }
            if matches.count > 1 {
                if let byRepo = matchRepo(matches, in: lower) {
                    return .steer(session: byRepo, prompt: finalPrompt, confidence: .high)
                }
                return .ambiguous(
                    prompt: finalPrompt,
                    message: "Multiple \(matches[0].displayTitle) sessions are running — pick one.",
                    candidates: matches
                )
            }
        }

        if let byRepo = matchRepo(sessions, in: lower) {
            return .steer(session: byRepo, prompt: finalPrompt, confidence: .medium)
        }

        if sessions.count == 1 {
            return .steer(session: sessions[0], prompt: finalPrompt, confidence: .medium)
        }

        return .ambiguous(
            prompt: finalPrompt,
            message: "Which agent should receive this?",
            candidates: Array(sessions.prefix(6))
        )
    }

    static func buildSummary(sessions: [LiveSession], liveFeed: [FleetFeedEvent]) -> SuperAgentIntent {
        let working = sessions.filter { $0.status == "Running" || $0.effectiveActivity?.isWorking == true }.count
        let waiting = sessions.reduce(0) { $0 + $1.gates.filter { !$0.submitted && $0.expiresAt > .now }.count }
        let headline: String
        switch (working, waiting) {
        case (0, 0):
            headline = sessions.isEmpty
                ? "No active sessions"
                : "\(sessions.count) session\(sessions.count == 1 ? "" : "s") connected"
        case (let w, 0):
            headline = "\(w) working · none waiting"
        case (0, let p):
            headline = "\(p) waiting for you"
        case (let w, let p):
            headline = "\(w) working · \(p) waiting for you"
        }

        var lines: [String] = []
        for s in sessions where !s.gates.isEmpty {
            if let g = s.gates.first(where: { !$0.submitted && $0.expiresAt > .now }) {
                lines.append("Needs approval · \(s.displayTitle) — \(g.parsedSummary.body)")
            }
        }
        for s in sessions.prefix(4) {
            let repo = s.repo.map { " · \($0)" } ?? ""
            let detail = s.effectiveActivity?.displayLabel ?? s.statusText
            lines.append("\(s.displayTitle)\(repo) — \(detail)")
        }
        if lines.isEmpty, let latest = liveFeed.first {
            lines.append("\(latest.sessionLabel) — \(latest.text)")
        }
        return .summary(headline: headline, lines: Array(lines.prefix(5)), workingCount: working, waitingCount: waiting)
    }

    private static func isSummaryQuery(_ lower: String) -> Bool {
        let trimmed = lower.trimmingCharacters(in: CharacterSet(charactersIn: "?!.,"))
        let exact: Set<String> = [
            "status", "summary", "updates", "update", "fleet", "agents",
            "what's running", "whats running", "what is running",
            "what's happening", "whats happening", "what is happening",
            "who is waiting", "who's waiting", "anything waiting",
        ]
        return exact.contains(trimmed)
            || trimmed.hasPrefix("what's running")
            || trimmed.hasPrefix("status of")
    }

    private static func stripLead(_ text: String) -> String {
        let lower = text.lowercased()
        for prefix in [
            "hey edith,", "hey edith", "edith,", "edith",
            "tell ", "ask ", "send to ", "message ", "ping ", "have ", "route to ",
        ] where lower.hasPrefix(prefix) {
            let rest = String(text.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
            return prefix.contains("edith") ? stripLead(rest) : rest
        }
        return text
    }

    private static func detectRuntimeAndPrompt(_ raw: String) -> (String?, String) {
        let stripped = stripLead(raw.trimmingCharacters(in: .whitespacesAndNewlines))
        let body = stripped.hasPrefix("@") ? String(stripped.dropFirst()) : stripped
        let lower = body.lowercased()

        for (canonical, aliases) in runtimeAliases {
            for alias in aliases {
                if lower.hasPrefix(alias) {
                    let afterIdx = body.index(body.startIndex, offsetBy: alias.count, limitedBy: body.endIndex) ?? body.endIndex
                    let rest = body[afterIdx...]
                    if rest.isEmpty || " :,.-".contains(rest.first!) {
                        var prompt = rest.trimmingCharacters(in: .whitespacesAndNewlines)
                        for conn in [":", ",", "to ", "that ", "- ", "— "] where prompt.lowercased().hasPrefix(conn) {
                            prompt = String(prompt.dropFirst(conn.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                        }
                        return (canonical, prompt)
                    }
                }
            }
        }
        return (nil, stripped)
    }

    private static func detectGateAction(_ lower: String) -> (Bool, String)? {
        for (approve, verbs) in [
            (true, ["approve ", "allow ", "confirm ", "accept "]),
            (false, ["deny ", "reject ", "decline ", "block "]),
        ] {
            for verb in verbs where lower.hasPrefix(verb) {
                return (approve, verb)
            }
        }
        return nil
    }

    private static func runtimeMatches(_ session: LiveSession, wanted: String) -> Bool {
        let title = session.displayTitle.lowercased()
        let id = session.id.lowercased()
        if title.contains(wanted) || id.contains(wanted) { return true }
        switch wanted {
        case "claude-code": return title.contains("claude")
        case "antigravity": return title.contains("antigravity") || title.contains("agy")
        case "chatgpt": return title.contains("chat") || title.contains("gpt")
        case "cursor": return title.contains("cursor")
        default: return false
        }
    }

    private static func matchRepo(_ sessions: [LiveSession], in lower: String) -> LiveSession? {
        sessions.first { s in
            guard let repo = s.repo?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                  !repo.isEmpty else { return false }
            return lower.contains(repo)
        }
    }
}
