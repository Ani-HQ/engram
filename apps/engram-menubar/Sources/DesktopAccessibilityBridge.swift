import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

// MARK: - Supported Desktop Apps

struct DesktopAppSpec: Equatable, Identifiable, Sendable {
    let runtime: String
    let label: String
    let bundleIds: [String]

    var id: String { runtime }

    static let supported: [DesktopAppSpec] = [
        DesktopAppSpec(runtime: "antigravity", label: "Antigravity", bundleIds: ["com.google.antigravity"]),
        DesktopAppSpec(runtime: "cursor", label: "Cursor", bundleIds: ["com.todesktop.230313mzl4w4u92"]),
        DesktopAppSpec(runtime: "claude-desktop", label: "Claude Desktop", bundleIds: ["com.anthropic.claudefordesktop"]),
        DesktopAppSpec(runtime: "chatgpt", label: "ChatGPT", bundleIds: ["com.openai.codex", "com.openai.chat"]),
    ]

    static func spec(for runtime: String) -> DesktopAppSpec? {
        supported.first { $0.runtime == runtime }
    }

    static func spec(forBundleId bundleId: String) -> DesktopAppSpec? {
        supported.first { $0.bundleIds.contains(bundleId) }
    }
}

struct DetectedDesktopApp: Equatable, Identifiable, Sendable {
    let runtime: String
    let label: String
    let bundleId: String
    let pid: pid_t
    let windowTitle: String?
    let hasComposer: Bool
    var isGenerating: Bool = false
    var activityPhase: String? = nil
    var activityDetail: String? = nil
    var feedLines: [String] = []

    var id: String { runtime }

    func toPayload() -> [String: Any] {
        var obj: [String: Any] = [
            "runtime": runtime,
            "bundleId": bundleId,
            "pid": Int(pid),
            "hasComposer": hasComposer,
            "isGenerating": isGenerating,
        ]
        if let windowTitle, !windowTitle.isEmpty {
            obj["windowTitle"] = windowTitle
        }
        if let activityPhase, !activityPhase.isEmpty {
            obj["activityPhase"] = activityPhase
        }
        if let activityDetail, !activityDetail.isEmpty {
            obj["activityDetail"] = activityDetail
        }
        if !feedLines.isEmpty {
            obj["feedLines"] = feedLines
        }
        return obj
    }
}

struct DesktopTextSnippet: Equatable, Sendable {
    let text: String
    let frame: CGRect
}

struct FrontmostFocusSnapshot: Equatable, Sendable {
    let bundleId: String
    let appName: String
    let pid: pid_t
    let windowTitle: String?
    let userIdleSeconds: TimeInterval
    let screenLocked: Bool

    func toPayload() -> [String: Any] {
        var obj: [String: Any] = [
            "bundleId": bundleId,
            "appName": appName,
            "pid": Int(pid),
            "userIdleSeconds": max(0, Int(userIdleSeconds.rounded())),
        ]
        if let windowTitle, !windowTitle.isEmpty {
            obj["windowTitle"] = windowTitle
        }
        return obj
    }
}

enum AgentFocusMatcher {
    static let maxActiveIdleSeconds: TimeInterval = 60.0

    static let knownTerminalBundleIds: Set<String> = [
        "dev.warp.Warp-Stable",
        "dev.warp.Warp-Preview",
        "com.googlecode.iterm2",
        "com.apple.Terminal",
        "com.mitchellh.ghostty",
        "net.kovidgoyal.kitty",
        "io.alacritty",
        "com.github.wez.wezterm",
        "co.zeit.hyper",
    ]

    static func normalizedRuntime(_ raw: String?) -> String {
        let lower = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch lower {
        case "claude", "claude code", "claude-code": return "claude-code"
        case "claude desktop", "claude-desktop": return "claude-desktop"
        case "codex", "codex cli": return "codex"
        case "chatgpt", "openai", "chatgpt desktop": return "chatgpt"
        case "antigravity", "agy", "antigravity cli", "antigravity-cli": return "antigravity"
        case "cursor", "cursor-agent", "cursor cli": return "cursor"
        case "gemini", "gemini cli", "gemini-cli": return "gemini-cli"
        default: return lower
        }
    }

    private static func projectBasename(project: String?, cwd: String?) -> String? {
        if let p = project?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty {
            let last = (p as NSString).lastPathComponent
            if !last.isEmpty && last != "/" { return last.lowercased() }
        }
        if let c = cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !c.isEmpty,
           !c.hasPrefix("desktop::"), !c.hasPrefix("grok-bot::") {
            let last = (c as NSString).lastPathComponent
            if !last.isEmpty && last != "/" { return last.lowercased() }
        }
        return nil
    }

    private static func terminalAppMatches(
        focus: FrontmostFocusSnapshot,
        hostPid: Int?,
        hostAppName: String?,
        termProgram: String?
    ) -> Bool {
        if let hostPid, hostPid > 1, hostPid == Int(focus.pid) {
            return true
        }
        let frontBundle = focus.bundleId.lowercased()
        let frontName = focus.appName.lowercased()
        if let appName = hostAppName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !appName.isEmpty,
           frontName == appName || frontName.contains(appName) || appName.contains(frontName) {
            return true
        }
        if let tp = termProgram?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !tp.isEmpty {
            if tp.contains("warp") && frontBundle.contains("warp") { return true }
            if tp.contains("iterm") && frontBundle.contains("iterm") { return true }
            if tp.contains("apple_terminal") && frontBundle == "com.apple.terminal" { return true }
            if tp.contains("ghostty") && frontBundle.contains("ghostty") { return true }
            if tp.contains("kitty") && frontBundle.contains("kitty") { return true }
            if tp.contains("wezterm") && frontBundle.contains("wezterm") { return true }
            if tp.contains("alacritty") && frontBundle.contains("alacritty") { return true }
        }
        let hasExplicitTerminalHint = (hostPid ?? 0) > 1
            || !(hostAppName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            || !(termProgram?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        if !hasExplicitTerminalHint && knownTerminalBundleIds.contains(focus.bundleId) {
            return true
        }
        return false
    }

    /// Returns true only when the user is actively at the Mac (unlocked, idle < 60s)
    /// and the frontmost app/window matches this alert's respective agent.
    static func isAgentFocused(
        runtime: String?,
        project: String?,
        cwd: String?,
        terminalHostPid: Int?,
        terminalHostAppName: String?,
        termProgram: String?,
        focus: FrontmostFocusSnapshot?
    ) -> Bool {
        guard let focus else { return false }
        guard !focus.screenLocked, focus.userIdleSeconds < maxActiveIdleSeconds else { return false }
        let norm = normalizedRuntime(runtime)
        guard !norm.isEmpty else { return false }

        let proj = projectBasename(project: project, cwd: cwd)
        let title = focus.windowTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let lowerTitle = title.lowercased()

        // 1. Direct desktop app match
        if let spec = DesktopAppSpec.spec(for: norm), spec.bundleIds.contains(focus.bundleId) {
            if norm == "claude-desktop" || norm == "chatgpt" {
                return true
            }
            // Multi-window IDEs (Antigravity, Cursor): verify project window when both are known.
            if !lowerTitle.isEmpty, let proj, proj.count >= 2 {
                return lowerTitle.contains(proj)
            }
            return true
        }

        // 2. Terminal-hosted CLI agent match
        guard matchesTerminalCapableRuntime(norm) else { return false }
        guard terminalAppMatches(
            focus: focus,
            hostPid: terminalHostPid,
            hostAppName: terminalHostAppName,
            termProgram: termProgram
        ) else {
            return false
        }

        // Multi-tab precision when terminal window title is readable
        if !lowerTitle.isEmpty {
            let looksLikeClaudeTab = title.hasPrefix("✳") || title.hasPrefix("⠂") || title.hasPrefix("⠐") || lowerTitle.contains("claude")
            let looksLikeAgyTab = title.contains("⚑") || lowerTitle.contains("needs you") || lowerTitle.contains("agy")

            // Never suppress if the active terminal tab explicitly belongs to another runtime.
            if norm == "antigravity" && looksLikeClaudeTab && !looksLikeAgyTab {
                return false
            }
            if norm == "claude-code" && looksLikeAgyTab && !looksLikeClaudeTab {
                return false
            }

            if let proj, proj.count >= 2, lowerTitle.contains(proj) {
                return true
            }
            switch norm {
            case "antigravity":
                return looksLikeAgyTab
            case "claude-code":
                return looksLikeClaudeTab
            case "codex":
                return lowerTitle.contains("codex")
            case "gemini-cli":
                return lowerTitle.contains("gemini")
            case "cursor":
                return lowerTitle.contains("cursor")
            case "pty":
                return true
            default:
                return false
            }
        }

        // No AX title available: only suppress when we matched the exact host terminal process.
        if let hostPid = terminalHostPid, hostPid > 1, hostPid == Int(focus.pid) {
            return true
        }
        return false
    }

    private static func matchesTerminalCapableRuntime(_ norm: String) -> Bool {
        switch norm {
        case "claude-code", "codex", "gemini-cli", "antigravity", "cursor", "pty":
            return true
        default:
            return false
        }
    }
}

struct DesktopActivityClassification: Equatable, Sendable {
    let isGenerating: Bool
    let activityPhase: String
    let activityDetail: String?
    let feedLines: [String]
}

enum DesktopActivityClassifier {
    static let maxFeedLines = 5
    static let maxFeedLineChars = 240
    static let maxDetailChars = 160
    static let stopButtonKeywords: [String] = [
        "stop generating", "stop response", "cancel response", "stop streaming",
        "abort", "interrupt", "stop",
    ]
    static let statusKeywords: [(needle: String, phase: String)] = [
        ("thinking", "thinking"),
        ("reasoning", "thinking"),
        ("analyzing", "thinking"),
        ("running command", "running_tool"),
        ("running tool", "running_tool"),
        ("executing", "running_tool"),
        ("searching", "running_tool"),
        ("reading file", "running_tool"),
        ("editing", "running_tool"),
        ("writing", "running_tool"),
        ("generating", "generating"),
        ("responding", "generating"),
        ("working", "generating"),
        ("waiting for approval", "waiting"),
        ("needs approval", "waiting"),
        ("needs your permission", "waiting"),
        ("requires confirmation", "waiting"),
        ("do you want to proceed", "waiting"),
        ("allow once", "waiting"),
    ]
    static let ignoredSnippetExact: Set<String> = [
        "send", "stop", "cancel", "copy", "retry", "edit", "delete", "new chat",
        "settings", "search", "close", "minimize", "maximize", "file", "view",
        "help", "window", "terminal", "explorer", "extensions", "debug",
        "source control", "problems", "output", "ports", "ok", "yes", "no",
        "medium", "high", "low", "auto", "fast", "threads", "inbox", "projects",
        "repositories", "changes", "history", "archived", "done", "idle",
    ]
    static let ignoredSnippetContains: [String] = [
        "select a repository",
        "tasks done",
    ]
    static let modelPillPrefixes: [String] = [
        "opus ", "sonnet ", "haiku ", "gpt-", "gemini ",
    ]

    static func classify(
        stopButtonDetected: Bool,
        hasBusyIndicator: Bool,
        rawSnippets: [String],
        composerValue: String?,
        appLabel: String
    ) -> DesktopActivityClassification {
        classify(
            stopButtonDetected: stopButtonDetected,
            hasBusyIndicator: hasBusyIndicator,
            snippets: rawSnippets.map { DesktopTextSnippet(text: $0, frame: .zero) },
            composerFrame: nil,
            composerValue: composerValue,
            appLabel: appLabel
        )
    }

    static func classify(
        stopButtonDetected: Bool,
        hasBusyIndicator: Bool,
        snippets: [DesktopTextSnippet],
        composerFrame: CGRect?,
        composerValue: String?,
        appLabel: String
    ) -> DesktopActivityClassification {
        let trimmedComposer = composerValue?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""

        let useSpatialFilter: Bool
        if let cf = composerFrame, cf.width > 0, cf.height > 0 {
            useSpatialFilter = true
        } else {
            useSpatialFilter = false
        }

        let orderedSnippets: [DesktopTextSnippet]
        if useSpatialFilter, let cf = composerFrame {
            orderedSnippets = snippets
                .filter { snippet in
                    guard snippet.frame.width > 0, snippet.frame.height > 0 else { return true }
                    // Strictly above composer (small slack for rounded border padding)
                    guard snippet.frame.maxY <= cf.minY + 12 else { return false }
                    // Horizontally aligned with the chat column (excludes sidebars)
                    return snippet.frame.maxX >= cf.minX - 48 && snippet.frame.minX <= cf.maxX + 48
                }
                .sorted { a, b in
                    if abs(a.frame.minY - b.frame.minY) > 2 {
                        return a.frame.minY < b.frame.minY
                    }
                    return a.frame.minX < b.frame.minX
                }
        } else {
            orderedSnippets = snippets
        }

        var cleaned: [String] = []
        var seen = Set<String>()
        var detectedPhase: String?
        var detectedDetail: String?

        for snippet in orderedSnippets {
            let line = normalizeLine(snippet.text, maxChars: maxFeedLineChars)
            guard !line.isEmpty else { continue }
            let lower = line.lowercased()
            if ignoredSnippetExact.contains(lower) { continue }
            if ignoredSnippetContains.contains(where: { lower.contains($0) }) { continue }
            if line.count <= 32 && modelPillPrefixes.contains(where: { lower.hasPrefix($0) }) {
                continue
            }
            let hasStatusKeyword = statusKeywords.contains { lower.contains($0.needle) }
            if line.count < 12 && !hasStatusKeyword { continue }
            // Never leak the user's unsent composer draft into live feeds.
            if !trimmedComposer.isEmpty {
                if lower == trimmedComposer { continue }
                if trimmedComposer.count >= 10 && lower.contains(trimmedComposer) { continue }
            }
            if detectedPhase == nil && line.count <= 96 && hasStatusKeyword {
                for entry in statusKeywords where lower.contains(entry.needle) {
                    detectedPhase = entry.phase
                    detectedDetail = String(line.prefix(maxDetailChars))
                    break
                }
            }
            if seen.insert(lower).inserted {
                cleaned.append(line)
            }
        }

        let feedLines = Array(cleaned.suffix(maxFeedLines))
        let isGenerating = stopButtonDetected || hasBusyIndicator
        let phase: String
        let detail: String?
        if isGenerating {
            phase = (detectedPhase == "idle" ? nil : detectedPhase) ?? "generating"
            detail = detectedDetail ?? "Generating in \(appLabel)"
        } else if detectedPhase == "waiting" {
            phase = "waiting"
            detail = detectedDetail ?? "Waiting in \(appLabel)"
        } else {
            phase = "idle"
            detail = feedLines.last.map { String($0.prefix(maxDetailChars)) }
        }
        return DesktopActivityClassification(
            isGenerating: isGenerating,
            activityPhase: phase,
            activityDetail: detail,
            feedLines: feedLines
        )
    }

    static func normalizeLine(_ raw: String, maxChars: Int) -> String {
        let collapsed = raw
            .replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\t", with: " ")
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard collapsed.count > maxChars else { return collapsed }
        return String(collapsed.prefix(maxChars - 1)) + "…"
    }

    static func looksLikeStopButton(title: String?, description: String?) -> Bool {
        let combined = [title, description]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        guard !combined.isEmpty, combined.count <= 48 else { return false }
        return stopButtonKeywords.contains { needle in
            if needle == "stop" {
                return combined == "stop" || combined.hasPrefix("stop ") || combined.hasSuffix(" stop")
            }
            return combined.contains(needle)
        }
    }
}

struct DesktopBridgeCommand: Decodable, Equatable, Sendable {
    let commandId: String
    let runtime: String
    let sessionId: String
    let repoHint: String?
    let windowHint: String?
    let text: String
    let timestampMs: Int64
}

struct DesktopBridgeCommandsResponse: Decodable {
    let ok: Bool?
    let commands: [DesktopBridgeCommand]
}

enum DesktopDeliveryOutcome: Equatable, Sendable {
    case delivered
    case failed(code: String)
}

// MARK: - Pure Testable Composer Selection Heuristic

struct DesktopComposerCandidate: Equatable, Sendable {
    let index: Int
    let role: String
    let descriptionText: String
    let frame: CGRect
    let isSettable: Bool
    let isFocused: Bool

    static let allowedRoles: Set<String> = ["AXTextArea", "AXTextField", "AXComboBox"]
    static let excludedKeywords: [String] = [
        "search", "find", "filter", "quick open", "command palette", "go to file",
        "address", "url", "editor content", "monaco", "codemirror", "source code",
        "text editor", "terminal",
    ]
    static let composerKeywords: [String] = [
        "message", "ask", "prompt", "reply", "chat", "follow", "instruct",
        "describe", "what would you like", "how can i help", "talk to",
    ]
    static let minimumScore = 60

    static func score(_ candidate: DesktopComposerCandidate, in windowFrame: CGRect) -> Int? {
        guard candidate.isSettable || candidate.isFocused else { return nil }
        guard allowedRoles.contains(candidate.role) else { return nil }
        guard candidate.role != "AXSearchField" else { return nil }
        let lowerDesc = candidate.descriptionText.lowercased()
        if excludedKeywords.contains(where: { lowerDesc.contains($0) }) {
            return nil
        }
        guard candidate.frame.width >= 100, candidate.frame.height >= 16 else { return nil }
        // Monaco/CodeMirror editors are tall panes (> 260pt); chat composers are compact.
        let hasComposerKeyword = composerKeywords.contains(where: { lowerDesc.contains($0) })
        if candidate.frame.height > 260 && !hasComposerKeyword {
            return nil
        }

        var score = 0
        if candidate.role == "AXTextArea" { score += 45 }
        if candidate.isFocused { score += 20 }
        if candidate.frame.width >= 180 { score += 20 }
        if candidate.frame.height >= 28 && candidate.frame.height <= 220 { score += 15 }
        if hasComposerKeyword {
            score += 55
        }
        var inLowerHalf = false
        if windowFrame.height > 0 {
            let relativeY = (candidate.frame.midY - windowFrame.minY) / windowFrame.height
            // In macOS screen/AX coords (origin top-left), chat composers live in the lower half.
            if relativeY >= 0.55 {
                score += 45
                inLowerHalf = true
            } else if relativeY >= 0.35 {
                score += 10
            } else {
                score -= 25
            }
        }
        // Require either an explicit composer keyword OR a compact focused lower-half text area.
        guard hasComposerKeyword || (candidate.role == "AXTextArea" && candidate.isFocused && inLowerHalf && candidate.frame.height <= 220) else {
            return nil
        }
        guard score >= minimumScore else { return nil }
        return score
    }

    static func selectBest(
        from candidates: [DesktopComposerCandidate],
        in windowFrame: CGRect
    ) -> DesktopComposerCandidate? {
        var best: (DesktopComposerCandidate, Int)?
        for candidate in candidates {
            guard let s = score(candidate, in: windowFrame) else { continue }
            if let current = best {
                if s > current.1 || (s == current.1 && candidate.frame.midY > current.0.frame.midY) {
                    best = (candidate, s)
                }
            } else {
                best = (candidate, s)
            }
        }
        return best?.0
    }
}

// MARK: - Live macOS Accessibility & Lock-Screen Engine

enum DesktopAccessibilityEngine {
    private static let maxTreeDepth = 48
    private static let maxVisitedNodes = 4000
    private static let typingIdleThresholdSeconds: TimeInterval = 1.5
    private static let pasteboardSnapshotTypesLimit = 64

    static func isAccessibilityTrusted(prompt: Bool = false) -> Bool {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        let options = [key: prompt] as CFDictionary
        return AXIsProcessTrustedWithOptions(options)
    }

    static func openAccessibilitySettings() {
        guard let url = URL(
            string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        ) else { return }
        NSWorkspace.shared.open(url)
    }

    /// Parse macOS `CGSessionCopyCurrentDictionary()` conservatively:
    /// - `nil` or missing/false `kCGSSessionOnConsoleKey` fails closed (`true`).
    /// - When on console, macOS omits `CGSSessionScreenIsLocked` while unlocked,
    ///   and sets it to `true`/`1` while locked.
    static func parseScreenLocked(from sessionDict: [String: Any]?) -> Bool {
        guard let sessionDict else { return true }
        guard (sessionDict["kCGSSessionOnConsoleKey"] as? NSNumber)?.boolValue == true else {
            return true
        }
        return (sessionDict["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue == true
    }

    static func isScreenLocked() -> Bool {
        parseScreenLocked(from: CGSessionCopyCurrentDictionary() as? [String: Any])
    }

    private static func enableManualAccessibility(for axApp: AXUIElement) {
        _ = AXUIElementSetAttributeValue(
            axApp,
            "AXManualAccessibility" as CFString,
            kCFBooleanTrue
        )
    }

    static func secondsSinceLastUserKeyEvent() -> TimeInterval {
        CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .keyDown)
    }

    static func secondsSinceLastUserActivity() -> TimeInterval {
        let events: [CGEventType] = [.keyDown, .mouseMoved, .leftMouseDown, .rightMouseDown, .scrollWheel]
        var best = TimeInterval.greatestFiniteMagnitude
        for eventType in events {
            let secs = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: eventType)
            if secs >= 0 && secs < best {
                best = secs
            }
        }
        return best.isFinite ? best : 0
    }

    static func captureFrontmostFocus(inspectTitle: Bool) -> FrontmostFocusSnapshot? {
        guard let frontmost = NSWorkspace.shared.frontmostApplication,
              let bundleId = frontmost.bundleIdentifier,
              !bundleId.isEmpty else {
            return nil
        }
        let locked = isScreenLocked()
        let idle = secondsSinceLastUserActivity()
        var windowTitle: String?
        if inspectTitle && !locked {
            let axApp = AXUIElementCreateApplication(frontmost.processIdentifier)
            var focusedWinRef: CFTypeRef?
            let win: AXUIElement?
            if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &focusedWinRef) == .success,
               let fw = focusedWinRef,
               CFGetTypeID(fw) == AXUIElementGetTypeID() {
                win = (fw as! AXUIElement)
            } else {
                win = selectWindow(in: axApp, repoHint: nil, windowHint: nil)
            }
            if let win, let raw = stringAttribute(win, attribute: kAXTitleAttribute as String) {
                let normalized = DesktopActivityClassifier.normalizeLine(raw, maxChars: 160)
                if !normalized.isEmpty {
                    windowTitle = normalized
                }
            }
        }
        return FrontmostFocusSnapshot(
            bundleId: bundleId,
            appName: frontmost.localizedName ?? bundleId,
            pid: frontmost.processIdentifier,
            windowTitle: windowTitle,
            userIdleSeconds: idle,
            screenLocked: locked
        )
    }

    static func detectRunningApps(inspectAccessibility: Bool) -> [DetectedDesktopApp] {
        var found: [DetectedDesktopApp] = []
        let running = NSWorkspace.shared.runningApplications
        for spec in DesktopAppSpec.supported {
            guard let app = running.first(where: {
                guard let bid = $0.bundleIdentifier, !$0.isTerminated else { return false }
                return spec.bundleIds.contains(bid)
            }), let bundleId = app.bundleIdentifier else {
                continue
            }
            var title: String?
            var hasComposer = false
            var activity = DesktopActivityClassification(
                isGenerating: false,
                activityPhase: "idle",
                activityDetail: nil,
                feedLines: []
            )
            if inspectAccessibility && !isScreenLocked() {
                let axApp = AXUIElementCreateApplication(app.processIdentifier)
                enableManualAccessibility(for: axApp)
                if let win = selectWindow(in: axApp, repoHint: nil, windowHint: nil) {
                    title = stringAttribute(win, attribute: kAXTitleAttribute as String)
                    let frame = frameAttribute(win)
                    let inspection = inspectWindow(in: win, windowFrame: frame, appLabel: spec.label)
                    hasComposer = inspection.composer != nil
                    activity = inspection.activity
                }
            }
            found.append(
                DetectedDesktopApp(
                    runtime: spec.runtime,
                    label: spec.label,
                    bundleId: bundleId,
                    pid: app.processIdentifier,
                    windowTitle: title?.trimmingCharacters(in: .whitespacesAndNewlines),
                    hasComposer: hasComposer,
                    isGenerating: activity.isGenerating,
                    activityPhase: activity.activityPhase,
                    activityDetail: activity.activityDetail,
                    feedLines: activity.feedLines
                )
            )
        }
        return found
    }

    @MainActor
    static func deliver(command: DesktopBridgeCommand) async -> DesktopDeliveryOutcome {
        guard let spec = DesktopAppSpec.spec(for: command.runtime) else {
            return .failed(code: "app_not_running")
        }
        guard isAccessibilityTrusted(prompt: false) else {
            return .failed(code: "accessibility_denied")
        }
        guard !isScreenLocked() else {
            return .failed(code: "screen_locked")
        }

        // Wait briefly if the user is actively typing on the Mac so we don't hijack focus mid-sentence.
        var idleAttempts = 0
        while secondsSinceLastUserKeyEvent() < typingIdleThresholdSeconds {
            if idleAttempts >= 12 {
                return .failed(code: "user_typing")
            }
            idleAttempts += 1
            try? await Task.sleep(for: .milliseconds(250))
            if isScreenLocked() {
                return .failed(code: "screen_locked")
            }
        }

        guard let runningApp = NSWorkspace.shared.runningApplications.first(where: {
            guard let bid = $0.bundleIdentifier, !$0.isTerminated else { return false }
            return spec.bundleIds.contains(bid)
        }) else {
            return .failed(code: "app_not_running")
        }

        let axApp = AXUIElementCreateApplication(runningApp.processIdentifier)
        enableManualAccessibility(for: axApp)
        guard let window = selectWindow(
            in: axApp,
            repoHint: command.repoHint,
            windowHint: command.windowHint
        ) else {
            return .failed(code: "composer_not_found")
        }

        let windowFrame = frameAttribute(window)
        guard let composer = findComposerElement(in: window, windowFrame: windowFrame) else {
            return .failed(code: "composer_not_found")
        }

        // Activate target window and verify frontmost PID + focused composer before ANY input.
        runningApp.activate()
        AXUIElementPerformAction(window, kAXRaiseAction as CFString)

        var activated = false
        for _ in 0..<8 {
            try? await Task.sleep(for: .milliseconds(100))
            guard isAccessibilityTrusted(prompt: false) else {
                return .failed(code: "accessibility_denied")
            }
            guard !isScreenLocked() else {
                return .failed(code: "screen_locked")
            }
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == runningApp.processIdentifier {
                activated = true
                break
            }
        }
        guard activated else {
            return .failed(code: "window_not_focused")
        }

        _ = AXUIElementSetAttributeValue(composer, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        try? await Task.sleep(for: .milliseconds(120))
        guard isAccessibilityTrusted(prompt: false) else {
            return .failed(code: "accessibility_denied")
        }
        guard !isScreenLocked() else {
            return .failed(code: "screen_locked")
        }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == runningApp.processIdentifier,
              focusedElementMatches(axApp: axApp, expected: composer)
        else {
            return .failed(code: "window_not_focused")
        }

        // Prefer direct AXValue insertion so clipboard is untouched when supported by the app.
        let verificationPrefix = String(command.text.prefix(min(24, command.text.count)))
        let setErr = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, command.text as CFString)
        var insertedDirectly = false
        if setErr == .success {
            try? await Task.sleep(for: .milliseconds(80))
            if let current = stringAttribute(composer, attribute: kAXValueAttribute as String),
               current.contains(verificationPrefix) {
                insertedDirectly = true
            }
        }

        var pasteboardToRestore: (NSPasteboard, [[(NSPasteboard.PasteboardType, Data)]], Int)?
        if !insertedDirectly {
            // Re-verify frontmost app + focused composer right before posting Cmd+V.
            guard isAccessibilityTrusted(prompt: false) else { return .failed(code: "accessibility_denied") }
            guard !isScreenLocked() else { return .failed(code: "screen_locked") }
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == runningApp.processIdentifier,
                  focusedElementMatches(axApp: axApp, expected: composer)
            else {
                return .failed(code: "window_not_focused")
            }

            let pasteboard = NSPasteboard.general
            let savedItems = snapshotPasteboard(pasteboard)
            pasteboard.clearContents()
            let item = NSPasteboardItem()
            item.setString(command.text, forType: .string)
            // Mark transient & concealed so clipboard managers skip the remote prompt.
            item.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
            item.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"))
            guard pasteboard.writeObjects([item]) else {
                restorePasteboard(pasteboard, items: savedItems)
                return .failed(code: "delivery_failed")
            }
            let writtenChangeCount = pasteboard.changeCount
            pasteboardToRestore = (pasteboard, savedItems, writtenChangeCount)

            guard postKeyCombo(keyCode: 0x09, flags: .maskCommand) else { // Cmd+V
                if pasteboard.changeCount == writtenChangeCount {
                    restorePasteboard(pasteboard, items: savedItems)
                }
                return .failed(code: "delivery_failed")
            }

            // Confirm the composer actually received the injected text before submitting Return
            // or restoring the user's clipboard (prevents submitting stale/restored clipboard!).
            var pastedConfirmed = false
            for _ in 0..<8 {
                try? await Task.sleep(for: .milliseconds(100))
                if let current = stringAttribute(composer, attribute: kAXValueAttribute as String),
                   current.contains(verificationPrefix) {
                    pastedConfirmed = true
                    break
                }
            }
            if !pastedConfirmed {
                if pasteboard.changeCount == writtenChangeCount {
                    restorePasteboard(pasteboard, items: savedItems)
                }
                return .failed(code: "delivery_failed")
            }
        }

        // Re-verify frontmost app + focused composer + lock state right before Return.
        guard isAccessibilityTrusted(prompt: false) else {
            if let (pb, saved, count) = pasteboardToRestore, pb.changeCount == count {
                restorePasteboard(pb, items: saved)
            }
            return .failed(code: "accessibility_denied")
        }
        guard !isScreenLocked() else {
            if let (pb, saved, count) = pasteboardToRestore, pb.changeCount == count {
                restorePasteboard(pb, items: saved)
            }
            return .failed(code: "screen_locked")
        }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == runningApp.processIdentifier,
              focusedElementMatches(axApp: axApp, expected: composer)
        else {
            if let (pb, saved, count) = pasteboardToRestore, pb.changeCount == count {
                restorePasteboard(pb, items: saved)
            }
            return .failed(code: "window_not_focused")
        }

        let submitted = postKeyCombo(keyCode: 0x24, flags: []) // Return
        try? await Task.sleep(for: .milliseconds(150))

        if let (pb, saved, count) = pasteboardToRestore, pb.changeCount == count {
            restorePasteboard(pb, items: saved)
        }
        return submitted ? .delivered : .failed(code: "delivery_failed")
    }

    private static func focusedElementMatches(axApp: AXUIElement, expected: AXUIElement) -> Bool {
        var focusedRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(axApp, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
              let focused = focusedRef,
              CFGetTypeID(focused) == AXUIElementGetTypeID()
        else {
            return false
        }
        return CFEqual(focused, expected)
    }

    // MARK: AX Tree Helpers

    private static func selectWindow(
        in axApp: AXUIElement,
        repoHint: String?,
        windowHint: String?
    ) -> AXUIElement? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &value)
        guard err == .success, let windows = value as? [AXUIElement], !windows.isEmpty else {
            return nil
        }
        let hints = [windowHint, repoHint]
            .compactMap { raw -> String? in
                guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                    return nil
                }
                let base = trimmed.hasPrefix("/") ? (trimmed as NSString).lastPathComponent : trimmed
                let lower = base.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                return lower.isEmpty ? nil : lower
            }
        let standardWindows = windows.filter {
            stringAttribute($0, attribute: kAXSubroleAttribute as String) == "AXStandardWindow"
        }
        let pool = standardWindows.isEmpty ? windows : standardWindows
        if !hints.isEmpty {
            for win in pool {
                if let title = stringAttribute(win, attribute: kAXTitleAttribute as String)?.lowercased(),
                   hints.contains(where: { title.contains($0) }) {
                    return win
                }
            }
            // Refuse to guess when multiple windows exist and none matches the session's repo/title.
            if pool.count > 1 {
                return nil
            }
        }
        return pool.first
    }

    private struct WindowInspection {
        let composer: AXUIElement?
        let activity: DesktopActivityClassification
    }

    private static func findComposerElement(in window: AXUIElement, windowFrame: CGRect) -> AXUIElement? {
        inspectWindow(in: window, windowFrame: windowFrame, appLabel: "Desktop App").composer
    }

    private static func inspectWindow(
        in window: AXUIElement,
        windowFrame: CGRect,
        appLabel: String
    ) -> WindowInspection {
        var stack: [(AXUIElement, Int, Bool)] = [(window, 0, false)]
        var visited = 0
        var elements: [AXUIElement] = []
        var candidates: [DesktopComposerCandidate] = []
        var stopButtonDetected = false
        var hasBusyIndicator = false
        var rawSnippets: [DesktopTextSnippet] = []
        let minChatY = windowFrame.height > 120 ? windowFrame.minY + 48 : windowFrame.minY

        while let (element, depth, insideExcluded) = stack.popLast(), visited < maxVisitedNodes {
            visited += 1
            let role = stringAttribute(element, attribute: kAXRoleAttribute as String)
            let subrole = stringAttribute(element, attribute: kAXSubroleAttribute as String) ?? ""
            if role == "AXSecureTextField" || subrole == (kAXSecureTextFieldSubrole as String) {
                continue
            }
            let roleDesc = stringAttribute(element, attribute: kAXRoleDescriptionAttribute as String)?.lowercased() ?? ""
            let title = stringAttribute(element, attribute: kAXTitleAttribute as String)
            let descAttr = stringAttribute(element, attribute: kAXDescriptionAttribute as String)
            let lowerMeta = [title, descAttr, roleDesc]
                .compactMap { $0?.lowercased() }
                .joined(separator: " ")

            // Skip password/editor/code/terminal panes when harvesting visible chat snippets.
            let isExcludedBranch = insideExcluded
                || lowerMeta.contains("monaco")
                || lowerMeta.contains("codemirror")
                || lowerMeta.contains("source code")
                || lowerMeta.contains("editor content")
                || lowerMeta.contains("password")
                || lowerMeta.contains("file explorer")
                || lowerMeta.contains("terminal")
                || lowerMeta.contains("xterm")
                || lowerMeta.contains("console")

            if let role {
                let isEditableRole = DesktopComposerCandidate.allowedRoles.contains(role)
                    || (role == "AXGroup" && (roleDesc == "text entry area" || subrole == "AXTextEntry"))
                if isEditableRole {
                    var valueSettable = DarwinBoolean(false)
                    let valSetErr = AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &valueSettable)
                    var focusedSettable = DarwinBoolean(false)
                    let focSetErr = AXUIElementIsAttributeSettable(element, kAXFocusedAttribute as CFString, &focusedSettable)
                    let isFocused = (boolAttribute(element, attribute: kAXFocusedAttribute as String) == true)
                    let desc = [
                        descAttr,
                        stringAttribute(element, attribute: kAXPlaceholderValueAttribute as String),
                        title,
                    ]
                    .compactMap { $0 }
                    .joined(separator: " ")

                    let candidate = DesktopComposerCandidate(
                        index: elements.count,
                        role: role == "AXGroup" ? "AXTextArea" : role,
                        descriptionText: desc,
                        frame: frameAttribute(element),
                        isSettable: (valSetErr == .success && valueSettable.boolValue)
                            || (focSetErr == .success && focusedSettable.boolValue),
                        isFocused: isFocused
                    )
                    elements.append(element)
                    candidates.append(candidate)
                } else if !isExcludedBranch && role == "AXButton" {
                    if boolAttribute(element, attribute: kAXEnabledAttribute as String) != false,
                       DesktopActivityClassifier.looksLikeStopButton(title: title, description: descAttr) {
                        stopButtonDetected = true
                    }
                } else if !isExcludedBranch && (role == "AXProgressIndicator" || role == "AXBusyIndicator") {
                    let frame = frameAttribute(element)
                    if frame.width >= 6 && frame.height >= 6 {
                        hasBusyIndicator = true
                    }
                } else if !isExcludedBranch && rawSnippets.count < 200 && role == "AXStaticText" {
                    let frame = frameAttribute(element)
                    if frame.width >= 40 && frame.height >= 10 && frame.minY >= minChatY,
                       let val = stringAttribute(element, attribute: kAXValueAttribute as String) ?? title {
                        let trimmed = val.trimmingCharacters(in: .whitespacesAndNewlines)
                        if trimmed.count >= 6 {
                            rawSnippets.append(DesktopTextSnippet(text: trimmed, frame: frame))
                        }
                    }
                }
            }

            if depth < maxTreeDepth {
                var childrenRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &childrenRef) == .success,
                   let children = childrenRef as? [AXUIElement] {
                    for child in children.reversed() {
                        stack.append((child, depth + 1, isExcludedBranch))
                    }
                }
            }
        }

        let bestCandidate = DesktopComposerCandidate.selectBest(from: candidates, in: windowFrame)
        let bestComposer = bestCandidate.map { elements[$0.index] }
        let composerFrame = bestCandidate?.frame
        let composerValue = bestComposer.flatMap { stringAttribute($0, attribute: kAXValueAttribute as String) }
        let activity = DesktopActivityClassifier.classify(
            stopButtonDetected: stopButtonDetected,
            hasBusyIndicator: hasBusyIndicator,
            snippets: rawSnippets,
            composerFrame: composerFrame,
            composerValue: composerValue,
            appLabel: appLabel
        )
        return WindowInspection(composer: bestComposer, activity: activity)
    }

    private static func stringAttribute(_ element: AXUIElement, attribute: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else {
            return nil
        }
        return value as? String
    }

    private static func boolAttribute(_ element: AXUIElement, attribute: String) -> Bool? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else {
            return nil
        }
        return (value as? NSNumber)?.boolValue
    }

    private static func frameAttribute(_ element: AXUIElement) -> CGRect {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posRef) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let posVal = posRef, let sizeVal = sizeRef,
              CFGetTypeID(posVal) == AXValueGetTypeID(),
              CFGetTypeID(sizeVal) == AXValueGetTypeID()
        else {
            return .zero
        }
        var point = CGPoint.zero
        var size = CGSize.zero
        AXValueGetValue(posVal as! AXValue, .cgPoint, &point)
        AXValueGetValue(sizeVal as! AXValue, .cgSize, &size)
        return CGRect(origin: point, size: size)
    }

    // MARK: Pasteboard Snapshot & Key Posting

    private static func snapshotPasteboard(_ pasteboard: NSPasteboard) -> [[(NSPasteboard.PasteboardType, Data)]] {
        guard let items = pasteboard.pasteboardItems else { return [] }
        return items.prefix(8).map { item in
            item.types.prefix(pasteboardSnapshotTypesLimit).compactMap { type in
                item.data(forType: type).map { (type, $0) }
            }
        }
    }

    private static func restorePasteboard(
        _ pasteboard: NSPasteboard,
        items: [[(NSPasteboard.PasteboardType, Data)]]
    ) {
        pasteboard.clearContents()
        guard !items.isEmpty else { return }
        let restored: [NSPasteboardItem] = items.map { pairs in
            let item = NSPasteboardItem()
            for (type, data) in pairs {
                item.setData(data, forType: type)
            }
            return item
        }
        pasteboard.writeObjects(restored)
    }

    private static func postKeyCombo(keyCode: CGKeyCode, flags: CGEventFlags) -> Bool {
        guard let source = CGEventSource(stateID: .hidSystemState),
              let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false)
        else {
            return false
        }
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
        return true
    }
}

// MARK: - Lifecycle Controller

@MainActor
final class DesktopBridgeController: ObservableObject {
    typealias AdminCall = (String, String, [String: Any]?, @escaping @Sendable (Int, Data?, Error?) -> Void) -> Void

    static let enabledDefaultsKey = "edith.desktopControl.enabled"

    @Published private(set) var enabled: Bool
    @Published private(set) var accessibilityTrusted: Bool = false
    @Published private(set) var screenLocked: Bool = false
    @Published private(set) var detectedApps: [DetectedDesktopApp] = []
    @Published private(set) var frontmostFocus: FrontmostFocusSnapshot?
    @Published private(set) var lastError: String?
    var onFocusChanged: (@MainActor (FrontmostFocusSnapshot?) -> Void)?

    private let defaults: UserDefaults
    private var adminCall: AdminCall?
    private var heartbeatTimer: Timer?
    private var commandTimer: Timer?
    private var isDelivering = false
    private var observers: [NSObjectProtocol] = []
    private var workspaceObservers: [NSObjectProtocol] = []

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.enabled = defaults.bool(forKey: Self.enabledDefaultsKey)
        self.accessibilityTrusted = DesktopAccessibilityEngine.isAccessibilityTrusted(prompt: false)
        self.screenLocked = DesktopAccessibilityEngine.isScreenLocked()
    }

    func start(adminCall: @escaping AdminCall) {
        self.adminCall = adminCall
        installObservers()
        refreshAndSendHeartbeat()
        heartbeatTimer?.invalidate()
        heartbeatTimer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.refreshAndSendHeartbeat()
            }
        }
        commandTimer?.invalidate()
        commandTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.pollCommandsIfReady()
            }
        }
    }

    func stop() {
        heartbeatTimer?.invalidate()
        heartbeatTimer = nil
        commandTimer?.invalidate()
        commandTimer = nil
        let center = DistributedNotificationCenter.default()
        for obs in observers {
            center.removeObserver(obs)
        }
        observers.removeAll()
        let wsCenter = NSWorkspace.shared.notificationCenter
        for obs in workspaceObservers {
            wsCenter.removeObserver(obs)
        }
        workspaceObservers.removeAll()
    }

    func setEnabled(_ newValue: Bool) {
        enabled = newValue
        defaults.set(newValue, forKey: Self.enabledDefaultsKey)
        lastError = nil
        if newValue {
            accessibilityTrusted = DesktopAccessibilityEngine.isAccessibilityTrusted(prompt: false)
        }
        refreshAndSendHeartbeat()
    }

    func requestAccessibilityAccess() {
        accessibilityTrusted = DesktopAccessibilityEngine.isAccessibilityTrusted(prompt: true)
        if !accessibilityTrusted {
            DesktopAccessibilityEngine.openAccessibilitySettings()
        }
        refreshAndSendHeartbeat()
    }

    func checkPermissionsAgain() {
        accessibilityTrusted = DesktopAccessibilityEngine.isAccessibilityTrusted(prompt: false)
        lastError = nil
        refreshAndSendHeartbeat()
    }

    func refreshAndSendHeartbeat() {
        accessibilityTrusted = DesktopAccessibilityEngine.isAccessibilityTrusted(prompt: false)
        screenLocked = DesktopAccessibilityEngine.isScreenLocked()
        let shouldInspect = enabled && accessibilityTrusted && !screenLocked
        detectedApps = enabled
            ? DesktopAccessibilityEngine.detectRunningApps(inspectAccessibility: shouldInspect)
            : []
        let focus = DesktopAccessibilityEngine.captureFrontmostFocus(inspectTitle: accessibilityTrusted && !screenLocked)
        frontmostFocus = focus
        onFocusChanged?(focus)

        guard let adminCall else { return }
        var payload: [String: Any] = [
            "enabled": enabled,
            "accessibilityTrusted": accessibilityTrusted,
            "screenLocked": screenLocked,
            "apps": detectedApps.map { $0.toPayload() },
        ]
        if let focus {
            payload["focus"] = focus.toPayload()
        }
        adminCall("POST", "/admin/desktop-bridge/heartbeat", payload) { [weak self] code, _, err in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if let err {
                    self.lastError = "Couldn’t reach Edith on this Mac: \(err.localizedDescription)"
                } else if code >= 400 {
                    self.lastError = "Desktop bridge sync failed (HTTP \(code))."
                } else {
                    self.lastError = nil
                }
            }
        }
    }

    private func pollCommandsIfReady() {
        guard enabled, accessibilityTrusted, !screenLocked, !detectedApps.isEmpty, !isDelivering,
              let adminCall
        else { return }

        adminCall("GET", "/admin/desktop-bridge/commands", nil) { [weak self] code, data, _ in
            guard code == 200, let data,
                  let response = try? JSONDecoder().decode(DesktopBridgeCommandsResponse.self, from: data),
                  !response.commands.isEmpty
            else { return }
            Task { @MainActor [weak self] in
                guard let self, !self.isDelivering else { return }
                self.isDelivering = true
                defer { self.isDelivering = false }
                for command in response.commands {
                    let outcome = await DesktopAccessibilityEngine.deliver(command: command)
                    self.sendAck(commandId: command.commandId, outcome: outcome)
                }
            }
        }
    }

    private func sendAck(commandId: String, outcome: DesktopDeliveryOutcome) {
        guard let adminCall else { return }
        var body: [String: Any] = ["commandId": commandId]
        switch outcome {
        case .delivered:
            body["ok"] = true
        case .failed(let code):
            body["ok"] = false
            body["error"] = code
        }
        adminCall("POST", "/admin/desktop-bridge/ack", body) { _, _, _ in }
    }

    private func installObservers() {
        let center = DistributedNotificationCenter.default()
        for name in ["com.apple.screenIsLocked", "com.apple.screenIsUnlocked"] {
            let obs = center.addObserver(
                forName: NSNotification.Name(name),
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.refreshAndSendHeartbeat()
                }
            }
            observers.append(obs)
        }
        let wsCenter = NSWorkspace.shared.notificationCenter
        let actObs = wsCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.refreshAndSendHeartbeat()
            }
        }
        workspaceObservers.append(actObs)
    }
}
