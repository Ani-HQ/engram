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

    var id: String { runtime }

    func toPayload() -> [String: Any] {
        var obj: [String: Any] = [
            "runtime": runtime,
            "bundleId": bundleId,
            "pid": Int(pid),
            "hasComposer": hasComposer,
        ]
        if let windowTitle, !windowTitle.isEmpty {
            obj["windowTitle"] = windowTitle
        }
        return obj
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
            if inspectAccessibility && !isScreenLocked() {
                let axApp = AXUIElementCreateApplication(app.processIdentifier)
                enableManualAccessibility(for: axApp)
                if let win = selectWindow(in: axApp, repoHint: nil, windowHint: nil) {
                    title = stringAttribute(win, attribute: kAXTitleAttribute as String)
                    let frame = frameAttribute(win)
                    hasComposer = findComposerElement(in: win, windowFrame: frame) != nil
                }
            }
            found.append(
                DetectedDesktopApp(
                    runtime: spec.runtime,
                    label: spec.label,
                    bundleId: bundleId,
                    pid: app.processIdentifier,
                    windowTitle: title?.trimmingCharacters(in: .whitespacesAndNewlines),
                    hasComposer: hasComposer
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

    private static func findComposerElement(in window: AXUIElement, windowFrame: CGRect) -> AXUIElement? {
        var stack: [(AXUIElement, Int)] = [(window, 0)]
        var visited = 0
        var elements: [AXUIElement] = []
        var candidates: [DesktopComposerCandidate] = []

        while let (element, depth) = stack.popLast(), visited < maxVisitedNodes {
            visited += 1
            if let role = stringAttribute(element, attribute: kAXRoleAttribute as String) {
                let roleDesc = stringAttribute(element, attribute: kAXRoleDescriptionAttribute as String)?.lowercased() ?? ""
                let subrole = stringAttribute(element, attribute: kAXSubroleAttribute as String) ?? ""
                let isEditableRole = DesktopComposerCandidate.allowedRoles.contains(role)
                    || (role == "AXGroup" && (roleDesc == "text entry area" || subrole == "AXTextEntry"))
                if isEditableRole {
                    var valueSettable = DarwinBoolean(false)
                    let valSetErr = AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &valueSettable)
                    var focusedSettable = DarwinBoolean(false)
                    let focSetErr = AXUIElementIsAttributeSettable(element, kAXFocusedAttribute as CFString, &focusedSettable)
                    let isFocused = (boolAttribute(element, attribute: kAXFocusedAttribute as String) == true)
                    let desc = [
                        stringAttribute(element, attribute: kAXDescriptionAttribute as String),
                        stringAttribute(element, attribute: kAXPlaceholderValueAttribute as String),
                        stringAttribute(element, attribute: kAXTitleAttribute as String),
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
                }
            }

            if depth < maxTreeDepth {
                var childrenRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &childrenRef) == .success,
                   let children = childrenRef as? [AXUIElement] {
                    for child in children.reversed() {
                        stack.append((child, depth + 1))
                    }
                }
            }
        }

        guard let best = DesktopComposerCandidate.selectBest(from: candidates, in: windowFrame) else {
            return nil
        }
        return elements[best.index]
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
    @Published private(set) var lastError: String?

    private let defaults: UserDefaults
    private var adminCall: AdminCall?
    private var heartbeatTimer: Timer?
    private var commandTimer: Timer?
    private var isDelivering = false
    private var observers: [NSObjectProtocol] = []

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

        guard let adminCall else { return }
        let payload: [String: Any] = [
            "enabled": enabled,
            "accessibilityTrusted": accessibilityTrusted,
            "screenLocked": screenLocked,
            "apps": detectedApps.map { $0.toPayload() },
        ]
        adminCall("POST", "/admin/desktop-bridge/heartbeat", payload) { [weak self] code, _, err in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if let err {
                    self.lastError = "Couldn’t reach daemon: \(err.localizedDescription)"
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
    }
}
