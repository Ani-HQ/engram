import AppKit
import CoreImage
import CoreImage.CIFilterBuiltins
import Foundation
import SwiftUI
import UniformTypeIdentifiers
import UserNotifications

struct AdminOverview: Decodable {
    let ok: Bool
    let daemon: DaemonInfo
    let workspace: WorkspaceInfo?
    let cloudSyncing: Bool
    let cloudError: String?
    let deviceAuth: DeviceFlowInfo?
    let localAgents: [LocalAgentEntry]
    let cloudConnections: [CloudConnectionEntry]
    let spheres: [SphereEntry]
    let approvals: [ApprovalEntry]
    let activeTasks: [HandoffTaskEntry]
    let recentWorkspaces: [WorkspaceFolderEntry]
    let terminals: [TerminalAppEntry]
    let preferredTerminal: String
    let autoCaptureCommits: Bool
    let remoteApprovalsEnabled: Bool
    let pairedRuntimesCount: Int
    let activeSessions: [ActiveSessionEntry]
    let pendingDrains: [PendingDrainEntry]
    let agentUsage: [AgentUsageEntry]

    enum CodingKeys: String, CodingKey {
        case ok, daemon, workspace, cloudSyncing, cloudError, deviceAuth
        case localAgents, cloudConnections, spheres, approvals
        case activeTasks, recentWorkspaces, terminals, preferredTerminal, autoCaptureCommits
        case remoteApprovalsEnabled, pairedRuntimesCount
        case activeSessions, pendingDrains, agentUsage
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decode(Bool.self, forKey: .ok)
        daemon = try c.decode(DaemonInfo.self, forKey: .daemon)
        workspace = try c.decodeIfPresent(WorkspaceInfo.self, forKey: .workspace)
        cloudSyncing = try c.decodeIfPresent(Bool.self, forKey: .cloudSyncing) ?? false
        cloudError = try c.decodeIfPresent(String.self, forKey: .cloudError)
        deviceAuth = try c.decodeIfPresent(DeviceFlowInfo.self, forKey: .deviceAuth)
        localAgents = try c.decodeIfPresent([LocalAgentEntry].self, forKey: .localAgents) ?? []
        cloudConnections = try c.decodeIfPresent([CloudConnectionEntry].self, forKey: .cloudConnections) ?? []
        spheres = try c.decodeIfPresent([SphereEntry].self, forKey: .spheres) ?? []
        approvals = try c.decodeIfPresent([ApprovalEntry].self, forKey: .approvals) ?? []
        activeTasks = try c.decodeIfPresent([HandoffTaskEntry].self, forKey: .activeTasks) ?? []
        recentWorkspaces = try c.decodeIfPresent([WorkspaceFolderEntry].self, forKey: .recentWorkspaces) ?? []
        terminals = try c.decodeIfPresent([TerminalAppEntry].self, forKey: .terminals) ?? []
        preferredTerminal = try c.decodeIfPresent(String.self, forKey: .preferredTerminal) ?? "auto"
        autoCaptureCommits = try c.decodeIfPresent(Bool.self, forKey: .autoCaptureCommits) ?? true
        remoteApprovalsEnabled = try c.decodeIfPresent(Bool.self, forKey: .remoteApprovalsEnabled) ?? true
        pairedRuntimesCount = try c.decodeIfPresent(Int.self, forKey: .pairedRuntimesCount) ?? 0
        activeSessions = try c.decodeIfPresent([ActiveSessionEntry].self, forKey: .activeSessions) ?? []
        pendingDrains = try c.decodeIfPresent([PendingDrainEntry].self, forKey: .pendingDrains) ?? []
        agentUsage = try c.decodeIfPresent([AgentUsageEntry].self, forKey: .agentUsage) ?? []
    }

    init(
        ok: Bool,
        daemon: DaemonInfo,
        workspace: WorkspaceInfo?,
        cloudSyncing: Bool,
        cloudError: String?,
        deviceAuth: DeviceFlowInfo?,
        localAgents: [LocalAgentEntry],
        cloudConnections: [CloudConnectionEntry],
        spheres: [SphereEntry],
        approvals: [ApprovalEntry],
        activeTasks: [HandoffTaskEntry],
        recentWorkspaces: [WorkspaceFolderEntry],
        terminals: [TerminalAppEntry],
        preferredTerminal: String,
        autoCaptureCommits: Bool,
        remoteApprovalsEnabled: Bool,
        pairedRuntimesCount: Int,
        activeSessions: [ActiveSessionEntry],
        pendingDrains: [PendingDrainEntry],
        agentUsage: [AgentUsageEntry]
    ) {
        self.ok = ok
        self.daemon = daemon
        self.workspace = workspace
        self.cloudSyncing = cloudSyncing
        self.cloudError = cloudError
        self.deviceAuth = deviceAuth
        self.localAgents = localAgents
        self.cloudConnections = cloudConnections
        self.spheres = spheres
        self.approvals = approvals
        self.activeTasks = activeTasks
        self.recentWorkspaces = recentWorkspaces
        self.terminals = terminals
        self.preferredTerminal = preferredTerminal
        self.autoCaptureCommits = autoCaptureCommits
        self.remoteApprovalsEnabled = remoteApprovalsEnabled
        self.pairedRuntimesCount = pairedRuntimesCount
        self.activeSessions = activeSessions
        self.pendingDrains = pendingDrains
        self.agentUsage = agentUsage
    }

    func replacingActiveSessions(_ next: [ActiveSessionEntry]) -> AdminOverview {
        AdminOverview(
            ok: ok,
            daemon: daemon,
            workspace: workspace,
            cloudSyncing: cloudSyncing,
            cloudError: cloudError,
            deviceAuth: deviceAuth,
            localAgents: localAgents,
            cloudConnections: cloudConnections,
            spheres: spheres,
            approvals: approvals,
            activeTasks: activeTasks,
            recentWorkspaces: recentWorkspaces,
            terminals: terminals,
            preferredTerminal: preferredTerminal,
            autoCaptureCommits: autoCaptureCommits,
            remoteApprovalsEnabled: remoteApprovalsEnabled,
            pairedRuntimesCount: pairedRuntimesCount,
            activeSessions: next,
            pendingDrains: pendingDrains,
            agentUsage: agentUsage
        )
    }
}

struct AgentQuotaWindow: Decodable, Identifiable {
    let id: String
    let label: String
    let usedPercent: Double
    let remainingPercent: Double
    let windowMinutes: Int?
    let resetsAt: String?
    let expired: Bool

    var shortLabel: String {
        if id == "five_hour" { return "5h" }
        if id == "weekly" { return "Weekly" }
        return label
    }

    var formattedRemaining: String {
        let rounded = (remainingPercent * 10).rounded() / 10
        if rounded.truncatingRemainder(dividingBy: 1) == 0 {
            return "\(Int(rounded))% left"
        }
        return String(format: "%.1f%% left", rounded)
    }

    var toneColor: Color {
        if expired { return Brand.muted }
        if remainingPercent <= 10 { return Brand.danger }
        if remainingPercent <= 25 { return Brand.warning }
        return Brand.accent
    }

    var resetSummary: String? {
        if expired { return "Reset · waiting for next turn" }
        guard let raw = resetsAt, !raw.isEmpty else { return nil }
        let frac = ISO8601DateFormatter()
        frac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        guard let date = frac.date(from: raw) ?? plain.date(from: raw) else { return nil }
        let secs = max(0, Int(date.timeIntervalSinceNow))
        if secs < 60 { return "Resets in <1m" }
        let mins = secs / 60
        if mins < 60 { return "Resets in \(mins)m" }
        let hours = mins / 60
        let remMins = mins % 60
        if hours < 24 {
            return remMins > 0 ? "Resets in \(hours)h \(remMins)m" : "Resets in \(hours)h"
        }
        let days = hours / 24
        let remHours = hours % 24
        return remHours > 0 ? "Resets in \(days)d \(remHours)h" : "Resets in \(days)d"
    }
}

struct AgentUsageEntry: Decodable, Identifiable {
    var id: String { "\(harness)::\(host ?? "cloud")" }
    let harness: String
    let label: String
    let host: String?
    let quotaSupported: Bool
    let source: String
    let planType: String?
    let windows: [AgentQuotaWindow]
    let todayTokens: UInt64?
    let sessionCostUsd: Double?
    let observedAt: String?

    var formattedTodayTokens: String? {
        guard let tokens = todayTokens, tokens > 0 else { return nil }
        if tokens >= 1_000_000 {
            return String(format: "%.1fM tok", Double(tokens) / 1_000_000.0)
        }
        if tokens >= 1_000 {
            return String(format: "%.1fK tok", Double(tokens) / 1_000.0)
        }
        return "\(tokens) tok"
    }
}

struct DaemonInfo: Decodable {
    let version: String
    let pid: Int
    let backend: String
    let cloudConfigured: Bool
    let companionLinked: Bool
    let host: String?
    let cacheEntries: Int
    let walPending: Int
    let walFailed: Int
    let catalogVersion: Int
}

struct WorkspaceInfo: Decodable {
    let id: Int
    let name: String
    let role: String?
}

struct DeviceFlowInfo: Decodable {
    let host: String
    let userCode: String
    let verificationUriComplete: String
    let connectAll: Bool
    let status: String
    let error: String?
    let workspaceName: String?
}

struct LocalAgentEntry: Decodable, Identifiable, Equatable {
    var id: String { harness }
    let harness: String
    let label: String
    let category: String
    let iconSymbol: String
    let installed: Bool
    let connected: Bool
    let connectionMode: String
    let configPath: String
    let detectedVia: String?
    let connectionId: String?
    let tokenName: String?
    let accessMode: String
    let spheres: [String]
    let canManageScope: Bool
    let launchMode: String
    let promptAutoInjected: Bool

    enum CodingKeys: String, CodingKey {
        case harness, label, category, iconSymbol, installed, connected
        case connectionMode, configPath, detectedVia, connectionId, tokenName
        case accessMode, spheres, canManageScope, launchMode, promptAutoInjected
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        harness = try c.decode(String.self, forKey: .harness)
        label = try c.decode(String.self, forKey: .label)
        category = try c.decode(String.self, forKey: .category)
        iconSymbol = try c.decode(String.self, forKey: .iconSymbol)
        installed = try c.decode(Bool.self, forKey: .installed)
        connected = try c.decode(Bool.self, forKey: .connected)
        connectionMode = try c.decode(String.self, forKey: .connectionMode)
        configPath = try c.decode(String.self, forKey: .configPath)
        detectedVia = try c.decodeIfPresent(String.self, forKey: .detectedVia)
        connectionId = try c.decodeIfPresent(String.self, forKey: .connectionId)
        tokenName = try c.decodeIfPresent(String.self, forKey: .tokenName)
        accessMode = try c.decodeIfPresent(String.self, forKey: .accessMode) ?? "read_write"
        spheres = try c.decodeIfPresent([String].self, forKey: .spheres) ?? ["all"]
        canManageScope = try c.decodeIfPresent(Bool.self, forKey: .canManageScope) ?? false
        launchMode = try c.decodeIfPresent(String.self, forKey: .launchMode) ?? "clipboard_only"
        promptAutoInjected = try c.decodeIfPresent(Bool.self, forKey: .promptAutoInjected) ?? false
    }
}

struct HandoffTaskEntry: Decodable, Identifiable, Equatable {
    let id: String
    let taskId: String?
    let canvasId: String?
    let title: String
    let objective: String
    let next: String
    let project: String?
    let repo: String?
    let branch: String?
    let sphere: String
    let assignedTo: String?
    let signals: [String]
    let updatedAt: String
    let suggestedCwd: String?
    let activeAgent: String?
}

private func isSelfEngramHost(appPath: String?, appName: String?) -> Bool {
    if let name = appName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
       ["edith", "engram", "edith.app", "engram.app"].contains(name) {
        return true
    }
    guard let path = appPath?.trimmingCharacters(in: .whitespacesAndNewlines), !path.isEmpty else { return false }
    return ["edith.app", "engram.app"].contains(URL(fileURLWithPath: path).lastPathComponent.lowercased())
}

private func friendlyHostAppLabel(from terminal: TerminalFocusInfo?) -> String? {
    guard let terminal else { return nil }
    if let name = terminal.hostAppName?.trimmingCharacters(in: .whitespacesAndNewlines),
       !name.isEmpty,
       !isSelfEngramHost(appPath: terminal.hostAppPath, appName: name) {
        return name
    }
    if let path = terminal.hostAppPath?.trimmingCharacters(in: .whitespacesAndNewlines),
       !path.isEmpty,
       !isSelfEngramHost(appPath: path, appName: nil) {
        let stem = URL(fileURLWithPath: path).deletingPathExtension().lastPathComponent
        if !stem.isEmpty { return stem }
    }
    if let tp = terminal.termProgram?.trimmingCharacters(in: .whitespacesAndNewlines),
       !tp.isEmpty {
        switch tp.lowercased() {
        case "warpterminal", "warp": return "Warp"
        case "ghostty", "xterm-ghostty": return "Ghostty"
        case "iterm.app", "iterm", "iterm2": return "iTerm2"
        case "apple_terminal", "terminal": return "Terminal"
        case "vscode", "visual studio code": return "VS Code"
        case "wezterm": return "WezTerm"
        case "kitty": return "kitty"
        case "alacritty": return "Alacritty"
        case "rio": return "Rio"
        default: return tp
        }
    }
    return nil
}

struct TerminalFocusInfo: Decodable, Equatable, Sendable {
    let hostAppPath: String?
    let hostAppName: String?
    let hostPid: Int?
    let focusUrl: String?
    let termProgram: String?
    let termSessionId: String?
    let tmuxPane: String?
    let tty: String?

    var asDictionary: [String: Any] {
        var out: [String: Any] = [:]
        let selfEngram = isSelfEngramHost(appPath: hostAppPath, appName: hostAppName)
        if !selfEngram {
            if let v = hostAppPath, !v.isEmpty { out["hostAppPath"] = v }
            if let v = hostAppName, !v.isEmpty { out["hostAppName"] = v }
            if let v = hostPid, v > 1 { out["hostPid"] = v }
        }
        if let v = focusUrl, !v.isEmpty { out["focusUrl"] = v }
        if let v = termProgram, !v.isEmpty { out["termProgram"] = v }
        if let v = termSessionId, !v.isEmpty { out["termSessionId"] = v }
        if let v = tmuxPane, !v.isEmpty { out["tmuxPane"] = v }
        if let v = tty, !v.isEmpty { out["tty"] = v }
        return out
    }
}

struct ActiveSessionEntry: Decodable, Identifiable, Equatable {
    var id: String {
        if let sid = sessionId, !sid.isEmpty {
            return "\(repoKey):\(runtime):\(sid)"
        }
        return "\(repoKey):\(runtime)"
    }
    let repoKey: String
    let cwd: String
    let runtime: String
    let label: String
    let sessionId: String?
    let lastEvent: String
    let lastSeenMs: Int64
    let recentTools: [String]
    let terminal: TerminalFocusInfo?
    let sessionState: String?
    let lastSummary: String?
    let subagentCount: Int?

    var groupKey: String {
        "\(runtime.lowercased())::\(repoKey)"
    }

    var effectiveState: String {
        switch sessionState?.lowercased() {
        case "blocked": return "blocked"
        case "waiting": return "waiting"
        default: return "working"
        }
    }

    var hostAppLabel: String? {
        friendlyHostAppLabel(from: terminal)
    }

    var repoName: String {
        let name = URL(fileURLWithPath: cwd).lastPathComponent
        return name.isEmpty ? "workspace" : name
    }
}

struct PendingDrainEntry: Decodable, Identifiable, Equatable {
    let id: String
    let repoKey: String
    let cwd: String
    let sourceRuntime: String
    let sourceLabel: String
    let targetHarness: String?
    let targetLabel: String
    let status: String
    let promptInjected: Bool
    let remainingSecs: Int
    let capturedTaskId: String?
    let resultMessage: String?
    let resultPrompt: String?
}

struct WorkspaceFolderEntry: Decodable, Identifiable, Equatable {
    var id: String { path }
    let path: String
    let label: String
    let displayPath: String
    let repo: String?
    let branch: String?
}

struct TerminalAppEntry: Decodable, Identifiable, Equatable {
    let id: String
    let label: String
    let appPath: String
}

struct HandoffLaunchResponse: Decodable {
    let ok: Bool
    let status: String?
    let drainId: String?
    let sourceLabel: String?
    let taskId: String?
    let canvasId: String?
    let title: String?
    let prompt: String
    let cwd: String
    let displayCwd: String
    let launchMethod: String
    let promptAutoInjected: Bool
    let copiedToClipboard: Bool
    let launchedApp: String?
    let message: String
}

struct HandoffTarget: Identifiable, Equatable {
    let id: String
    let harness: String?
    let label: String
    let connectionId: String?
    let tokenName: String?
    let spheres: [String]
    let canManageScope: Bool
    let launchMode: String
    let promptAutoInjected: Bool
    let isLocal: Bool

    var actionCaption: String {
        if promptAutoInjected {
            if launchMode == "ide_workspace" { return "Open folder & prefill" }
            if launchMode == "web_prefill" { return "Open web chat & prefill" }
            return "Open terminal & start"
        }
        switch launchMode {
        case "terminal_cli": return "Open terminal + ⌘V"
        case "ide_workspace": return "Open folder + ⌘V"
        case "desktop_app": return "Open app + ⌘V"
        case "web_prefill": return "Open web chat & prefill"
        default: return "Copy prompt (⌘V)"
        }
    }
}

struct CloudConnectionEntry: Decodable, Identifiable, Equatable {
    let id: String
    let kind: String
    let name: String
    let displayName: String
    let harness: String?
    let accessMode: String
    let spheres: [String]
}

struct SphereEntry: Decodable, Identifiable, Equatable {
    var id: String { slug }
    let slug: String
    let label: String?
    let sensitivity: String?
}

struct NativeOptionEntry: Identifiable, Decodable, Equatable {
    let id: String
    let label: String
    let description: String?
    let decision: String
    let tone: String?
    let interactive: Bool

    enum CodingKeys: String, CodingKey {
        case id, label, description, decision, tone, interactive
    }

    init(
        id: String,
        label: String,
        description: String? = nil,
        decision: String = "approve",
        tone: String? = "secondary",
        interactive: Bool = false
    ) {
        self.id = id
        self.label = label
        self.description = description
        self.decision = decision
        self.tone = tone
        self.interactive = interactive
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        label = try c.decode(String.self, forKey: .label)
        description = try c.decodeIfPresent(String.self, forKey: .description)
        decision = try c.decodeIfPresent(String.self, forKey: .decision) ?? "approve"
        tone = try c.decodeIfPresent(String.self, forKey: .tone)
        interactive = try c.decodeIfPresent(Bool.self, forKey: .interactive) ?? false
    }
}

struct ApprovalEntry: Decodable, Identifiable, Equatable {
    var id: String { "\(kind):\(rawId)" }
    var stableAlertKey: String { "\(kind):\(localId ?? rawId)" }
    let kind: String
    let rawId: String
    let localId: String?
    let title: String
    let subtitle: String
    let targetSphere: String?
    let harness: String?
    let agentLabel: String?
    let project: String?
    let branch: String?
    let recentTools: [String]
    let options: [String]
    let nativeOptions: [NativeOptionEntry]
    let sessionId: String?
    let repoKey: String?
    let tool: String?
    let command: String?
    let cwd: String?
    let operationDigest: String?
    let reason: String?
    let terminal: TerminalFocusInfo?
    let createdAt: String?

    var isPermission: Bool {
        kind == "permission" || kind == "attention"
    }

    var isQuestion: Bool {
        kind == "question"
    }

    var isReview: Bool {
        kind == "review" || kind == "quarantine"
    }

    var isRemoteControl: Bool {
        isPermission || isQuestion
    }

    var displayNativeOptions: [NativeOptionEntry] {
        if !nativeOptions.isEmpty {
            return nativeOptions
        }
        if isQuestion && !options.isEmpty {
            return options.enumerated().map { idx, opt in
                NativeOptionEntry(
                    id: "answer:\(idx)",
                    label: opt,
                    description: nil,
                    decision: "approve",
                    tone: "secondary",
                    interactive: false
                )
            }
        }
        if isPermission {
            return [
                NativeOptionEntry(id: "approve", label: "Allow", description: "Once", decision: "approve", tone: "primary", interactive: true),
                NativeOptionEntry(id: "deny", label: "Deny", description: nil, decision: "deny", tone: "danger", interactive: true),
            ]
        }
        return []
    }

    var hasInteractiveQuestionOptions: Bool {
        isQuestion && nativeOptions.contains(where: { $0.interactive })
    }

    var hostAppLabel: String? {
        friendlyHostAppLabel(from: terminal)
    }

    /// Extracts branch from structured field or legacy `Branch X · Recent tools: Y` reason prefix.
    var effectiveBranch: String? {
        if let b = branch?.trimmingCharacters(in: .whitespacesAndNewlines), !b.isEmpty {
            return b
        }
        guard let raw = reason, let firstLine = raw.split(separator: "\n").first else { return nil }
        let line = String(firstLine).trimmingCharacters(in: .whitespaces)
        guard line.hasPrefix("Branch ") else { return nil }
        let after = String(line.dropFirst("Branch ".count))
        let piece = after.components(separatedBy: " · ").first?.trimmingCharacters(in: .whitespaces) ?? ""
        return piece.isEmpty ? nil : piece
    }

    /// Extracts recent tools from structured field or legacy reason prefix.
    var effectiveRecentTools: [String] {
        if !recentTools.isEmpty { return recentTools }
        guard let raw = reason, let firstLine = raw.split(separator: "\n").first else { return [] }
        let line = String(firstLine)
        guard let range = line.range(of: "Recent tools: ") else { return [] }
        return line[range.upperBound...]
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
    }

    /// Returns only the human-readable context prose (stripping legacy `Branch ... · Recent tools: ...` header lines).
    var cleanedContextNote: String? {
        guard let raw = reason?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        let lines = raw.components(separatedBy: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
        let filtered = lines.filter { line in
            if line.isEmpty { return false }
            if line.hasPrefix("Branch ") && (line.contains("Recent tools:") || !line.contains(".")) {
                return false
            }
            if line.hasPrefix("Recent tools:") { return false }
            if line.hasPrefix("Asked via AskUserQuestion on branch ") { return false }
            if line.hasPrefix("Plan review requested on branch ") { return false }
            return true
        }
        let joined = filtered.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        return joined.isEmpty ? nil : joined
    }

    var createdDate: Date? {
        guard let raw = createdAt, !raw.isEmpty else { return nil }
        let frac = ISO8601DateFormatter()
        frac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return frac.date(from: raw) ?? plain.date(from: raw)
    }

    var relativeAge: String? {
        guard let date = createdDate else { return nil }
        let secs = max(0, Int(Date().timeIntervalSince(date)))
        if secs < 60 { return "\(secs)s ago" }
        if secs < 3600 { return "\(secs / 60)m ago" }
        if secs < 86400 { return "\(secs / 3600)h ago" }
        return "\(secs / 86400)d ago"
    }

    enum CodingKeys: String, CodingKey {
        case kind
        case rawId = "id"
        case localId
        case title
        case subtitle
        case targetSphere
        case harness
        case agentLabel
        case project
        case branch
        case recentTools
        case options
        case nativeOptions
        case sessionId
        case repoKey
        case tool
        case command
        case cwd
        case operationDigest
        case reason
        case terminal
        case createdAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = try c.decode(String.self, forKey: .kind)
        rawId = try c.decode(String.self, forKey: .rawId)
        localId = try c.decodeIfPresent(String.self, forKey: .localId)
        title = try c.decode(String.self, forKey: .title)
        subtitle = try c.decode(String.self, forKey: .subtitle)
        targetSphere = try c.decodeIfPresent(String.self, forKey: .targetSphere)
        harness = try c.decodeIfPresent(String.self, forKey: .harness)
        agentLabel = try c.decodeIfPresent(String.self, forKey: .agentLabel)
        project = try c.decodeIfPresent(String.self, forKey: .project)
        branch = try c.decodeIfPresent(String.self, forKey: .branch)
        recentTools = try c.decodeIfPresent([String].self, forKey: .recentTools) ?? []
        options = try c.decodeIfPresent([String].self, forKey: .options) ?? []
        nativeOptions = try c.decodeIfPresent([NativeOptionEntry].self, forKey: .nativeOptions) ?? []
        sessionId = try c.decodeIfPresent(String.self, forKey: .sessionId)
        repoKey = try c.decodeIfPresent(String.self, forKey: .repoKey)
        tool = try c.decodeIfPresent(String.self, forKey: .tool)
        command = try c.decodeIfPresent(String.self, forKey: .command)
        cwd = try c.decodeIfPresent(String.self, forKey: .cwd)
        operationDigest = try c.decodeIfPresent(String.self, forKey: .operationDigest)
        reason = try c.decodeIfPresent(String.self, forKey: .reason)
        terminal = try c.decodeIfPresent(TerminalFocusInfo.self, forKey: .terminal)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt)
    }
}

struct CompiledRulePreview: Equatable {
    let sourceNl: String
    let backTranslation: String
    let ir: [String: AnyCodableValue]
    let toggles: [String: AnyCodableValue]
}

enum AnyCodableValue: Codable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case array([AnyCodableValue])
    case object([String: AnyCodableValue])
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { self = .null; return }
        if let b = try? container.decode(Bool.self) { self = .bool(b); return }
        if let n = try? container.decode(Double.self) { self = .number(n); return }
        if let s = try? container.decode(String.self) { self = .string(s); return }
        if let arr = try? container.decode([AnyCodableValue].self) { self = .array(arr); return }
        if let obj = try? container.decode([String: AnyCodableValue].self) { self = .object(obj); return }
        self = .null
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let s): try container.encode(s)
        case .number(let n): try container.encode(n)
        case .bool(let b): try container.encode(b)
        case .array(let a): try container.encode(a)
        case .object(let o): try container.encode(o)
        case .null: try container.encodeNil()
        }
    }
}

struct CompileRuleResponse: Decodable {
    let ir: [String: AnyCodableValue]
    let toggles: [String: AnyCodableValue]
    let backTranslation: String
}

private enum AppAppearance: String, CaseIterable {
    case system
    case light
    case dark

    var colorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }

    var next: AppAppearance {
        switch self {
        case .system: return .light
        case .light: return .dark
        case .dark: return .system
        }
    }

    var symbolName: String {
        switch self {
        case .system: return "circle.lefthalf.filled"
        case .light: return "sun.max"
        case .dark: return "moon"
        }
    }

    var helpText: String {
        switch self {
        case .system: return "Appearance: System (click for Light)"
        case .light: return "Appearance: Light (click for Dark)"
        case .dark: return "Appearance: Dark (click for System)"
        }
    }
}

/// Canonical Edith sculptural spiral monogram `e` mark, matching `web/brand/engram-mark.svg`.
private struct EdithMarkShape: Shape {
    private static func point(_ x: CGFloat, _ y: CGFloat, in rect: CGRect) -> CGPoint {
        // Normalize glyph bounds (x: 12.22..51.65, y: 11.57..52.31) into a centered 40.74×40.74 square.
        let side: CGFloat = 40.74
        let originX: CGFloat = 12.22 - 0.655
        let originY: CGFloat = 11.57
        let scale = min(rect.width, rect.height) / side
        let padX = rect.minX + (rect.width - side * scale) / 2
        let padY = rect.minY + (rect.height - side * scale) / 2
        return CGPoint(x: padX + (x - originX) * scale, y: padY + (y - originY) * scale)
    }

    static func cgPath(in rect: CGRect) -> CGPath {
        let p = CGMutablePath()
        let pt: (CGFloat, CGFloat) -> CGPoint = { point($0, $1, in: rect) }
        // Outer sculptural spiral contour (clockwise in y-down coordinates)
        p.move(to: pt(38.02, 28.09))
        p.addCurve(to: pt(30.29, 34.98), control1: pt(37.16, 31.72), control2: pt(33.78, 34.32))
        p.addCurve(to: pt(43.47, 29.63), control1: pt(35.22, 37.60), control2: pt(41.29, 34.40))
        p.addCurve(to: pt(43.45, 19.45), control1: pt(44.92, 26.45), control2: pt(44.99, 22.61))
        p.addCurve(to: pt(38.48, 14.68), control1: pt(42.42, 17.34), control2: pt(40.64, 15.57))
        p.addCurve(to: pt(18.49, 40.75), control1: pt(23.55, 8.53), control2: pt(11.83, 27.95))
        p.addCurve(to: pt(50.52, 40.97), control1: pt(24.99, 53.25), control2: pt(43.00, 51.15))
        p.addLine(to: pt(51.65, 41.88))
        p.addCurve(to: pt(47.74, 46.26), control1: pt(50.55, 43.50), control2: pt(49.19, 44.93))
        p.addCurve(to: pt(13.05, 38.69), control1: pt(37.11, 55.99), control2: pt(17.15, 53.75))
        p.addCurve(to: pt(12.27, 31.28), control1: pt(12.40, 36.29), control2: pt(12.15, 33.77))
        p.addCurve(to: pt(44.86, 15.41), control1: pt(13.04, 15.86), control2: pt(32.76, 5.25))
        p.addCurve(to: pt(48.72, 23.97), control1: pt(47.35, 17.50), control2: pt(48.71, 20.72))
        p.addCurve(to: pt(40.75, 36.13), control1: pt(48.73, 29.22), control2: pt(45.21, 33.73))
        p.addCurve(to: pt(23.60, 34.26), control1: pt(35.48, 38.96), control2: pt(27.59, 39.46))
        p.addCurve(to: pt(38.02, 28.09), control1: pt(23.55, 27.20), control2: pt(33.05, 22.33))
        p.closeSubpath()
        // Inner almond eye counter (counter-clockwise)
        p.move(to: pt(25.84, 31.38))
        p.addCurve(to: pt(34.85, 30.35), control1: pt(28.29, 34.27), control2: pt(32.99, 33.48))
        p.addCurve(to: pt(25.84, 31.38), control1: pt(32.56, 27.41), control2: pt(27.47, 28.06))
        p.closeSubpath()
        return p
    }

    func path(in rect: CGRect) -> Path {
        Path(Self.cgPath(in: rect))
    }
}

private enum EdithBrandIcon {
    private static let onlineImage: NSImage = renderMenuBarTemplate(alpha: 1.0)
    private static let offlineImage: NSImage = renderMenuBarTemplate(alpha: 0.45)

    static func menuBarTemplate(online: Bool) -> NSImage {
        online ? onlineImage : offlineImage
    }

    private static func renderMenuBarTemplate(alpha: CGFloat) -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: true) { _ in
            guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
            let drawRect = CGRect(x: 1.25, y: 1.25, width: 15.5, height: 15.5)
            ctx.setFillColor(NSColor.black.withAlphaComponent(alpha).cgColor)
            ctx.addPath(EdithMarkShape.cgPath(in: drawRect))
            ctx.fillPath(using: .evenOdd)
            return true
        }
        image.isTemplate = true
        return image
    }
}

enum Brand {
    private static func adaptive(light: NSColor, dark: NSColor) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let match = appearance.bestMatch(from: [.darkAqua, .aqua])
            return match == .aqua ? light : dark
        })
    }

    static let canvas = adaptive(
        light: NSColor(srgbRed: 0.980, green: 0.984, blue: 0.980, alpha: 1.0), // #FAFBFA
        dark: NSColor(srgbRed: 0.067, green: 0.075, blue: 0.075, alpha: 1.0)   // #111313
    )
    static let surface = adaptive(
        light: NSColor(srgbRed: 1.000, green: 1.000, blue: 1.000, alpha: 1.0), // #FFFFFF
        dark: NSColor(srgbRed: 0.094, green: 0.106, blue: 0.102, alpha: 1.0)   // #181B1A
    )
    static let raised = adaptive(
        light: NSColor(srgbRed: 0.953, green: 0.961, blue: 0.957, alpha: 1.0), // #F3F5F4
        dark: NSColor(srgbRed: 0.082, green: 0.098, blue: 0.094, alpha: 1.0)   // #151918
    )
    static let ink = adaptive(
        light: NSColor(srgbRed: 0.067, green: 0.086, blue: 0.082, alpha: 1.0), // #111615
        dark: NSColor(srgbRed: 0.929, green: 0.929, blue: 0.929, alpha: 1.0)   // #EDEDED
    )
    static let muted = adaptive(
        light: NSColor(srgbRed: 0.322, green: 0.369, blue: 0.353, alpha: 1.0), // #525E5A
        dark: NSColor(srgbRed: 0.631, green: 0.667, blue: 0.651, alpha: 1.0)   // #A1AAA6
    )
    static let accent = adaptive(
        light: NSColor(srgbRed: 0.059, green: 0.478, blue: 0.325, alpha: 1.0), // #0F7A53
        dark: NSColor(srgbRed: 0.467, green: 0.851, blue: 0.678, alpha: 1.0)   // #77D9AD
    )
    static let accentInk = adaptive(
        light: NSColor(srgbRed: 1.000, green: 1.000, blue: 1.000, alpha: 1.0), // #FFFFFF
        dark: NSColor(srgbRed: 0.063, green: 0.149, blue: 0.106, alpha: 1.0)   // #10261B
    )
    static let warning = adaptive(
        light: NSColor(srgbRed: 0.604, green: 0.357, blue: 0.024, alpha: 1.0), // #9A5B06
        dark: NSColor(srgbRed: 0.929, green: 0.776, blue: 0.525, alpha: 1.0)   // #EDC686
    )
    static let danger = adaptive(
        light: NSColor(srgbRed: 0.725, green: 0.169, blue: 0.153, alpha: 1.0), // #B92B27
        dark: NSColor(srgbRed: 0.929, green: 0.463, blue: 0.463, alpha: 1.0)   // #ED7676
    )
    static let hairline = adaptive(
        light: NSColor(srgbRed: 0.890, green: 0.910, blue: 0.898, alpha: 1.0), // #E3E8E5
        dark: NSColor(srgbRed: 0.165, green: 0.192, blue: 0.184, alpha: 1.0)   // #2A312F
    )
}

enum HubBootPhase: Equatable {
    case idle
    case checking
    case launching
    case waitingForSocket(attempt: Int)
    case loadingWorkspace
    case failed(String)

    var isActive: Bool {
        switch self {
        case .checking, .launching, .waitingForSocket, .loadingWorkspace:
            return true
        case .idle, .failed:
            return false
        }
    }

    var headline: String {
        switch self {
        case .idle:
            return "Local hub is paused"
        case .checking:
            return "Checking local hub…"
        case .launching:
            return "Starting local hub…"
        case .waitingForSocket:
            return "Binding local socket…"
        case .loadingWorkspace:
            return "Loading agents & workspace…"
        case .failed:
            return "Couldn’t start local hub"
        }
    }

    var stepIndex: Int {
        switch self {
        case .idle, .failed:
            return -1
        case .checking, .launching:
            return 0
        case .waitingForSocket:
            return 1
        case .loadingWorkspace:
            return 2
        }
    }

    var progress: Double {
        switch self {
        case .idle, .failed:
            return 0.0
        case .checking:
            return 0.24
        case .launching:
            return 0.44
        case .waitingForSocket(let attempt):
            return min(0.82, 0.52 + Double(attempt) * 0.04)
        case .loadingWorkspace:
            return 0.94
        }
    }
}

private struct NotificationFocusPayload: Sendable {
    let alertKey: String
    let kind: String
    let rawId: String
    let harness: String?
    let cwd: String?
    let project: String?
    let sessionId: String?
    let agentLabel: String?
    let operationDigest: String?
    let targetSphere: String?
    let isQuestion: Bool
    let hostAppPath: String?
    let hostAppName: String?
    let hostPid: Int?
    let focusUrl: String?
    let termProgram: String?
    let termSessionId: String?
    let tmuxPane: String?
    let tty: String?

    init?(userInfo: [AnyHashable: Any]) {
        guard let alertKey = userInfo["alertKey"] as? String, !alertKey.isEmpty else {
            return nil
        }
        let nonEmptyString: (String) -> String? = { key in
            guard let v = userInfo[key] as? String else { return nil }
            let trimmed = v.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        self.alertKey = alertKey
        self.kind = nonEmptyString("kind") ?? (alertKey.split(separator: ":").first.map(String.init) ?? "question")
        self.rawId = nonEmptyString("rawId") ?? ""
        self.harness = nonEmptyString("harness")
        self.cwd = nonEmptyString("cwd")
        self.project = nonEmptyString("project")
        self.sessionId = nonEmptyString("sessionId")
        self.agentLabel = nonEmptyString("agentLabel")
        self.operationDigest = nonEmptyString("operationDigest")
        self.targetSphere = nonEmptyString("targetSphere")
        self.isQuestion = (userInfo["isQuestion"] as? Bool) ?? (self.kind == "question")
        let rawPath = nonEmptyString("hostAppPath")
        let rawName = nonEmptyString("hostAppName")
        let selfEngram = isSelfEngramHost(appPath: rawPath, appName: rawName)
        self.hostAppPath = selfEngram ? nil : rawPath
        self.hostAppName = selfEngram ? nil : rawName
        let rawPid = (userInfo["hostPid"] as? Int).flatMap { $0 > 1 ? $0 : nil }
        self.hostPid = selfEngram ? nil : rawPid
        self.focusUrl = nonEmptyString("focusUrl")
        self.termProgram = nonEmptyString("termProgram")
        self.termSessionId = nonEmptyString("termSessionId")
        self.tmuxPane = nonEmptyString("tmuxPane")
        self.tty = nonEmptyString("tty")
    }

    var terminalFocusInfo: TerminalFocusInfo? {
        if hostAppPath == nil && hostAppName == nil && focusUrl == nil && termProgram == nil
            && termSessionId == nil && tmuxPane == nil && tty == nil {
            return nil
        }
        return TerminalFocusInfo(
            hostAppPath: hostAppPath,
            hostAppName: hostAppName,
            hostPid: hostPid,
            focusUrl: focusUrl,
            termProgram: termProgram,
            termSessionId: termSessionId,
            tmuxPane: tmuxPane,
            tty: tty
        )
    }
}

private enum NotificationActionId {
    static let questionCategory = "engram.question"
    static let permissionCategory = "engram.permission"
    static let open = "engram.open"
    static let reply = "engram.reply"
    static let dismiss = "engram.dismiss"
    static let approve = "engram.approve"
    static let deny = "engram.deny"
}

private final class AlertNotificationBridge: NSObject, UNUserNotificationCenterDelegate {
    private let onResponse: @Sendable (String, String?, NotificationFocusPayload) -> Void

    init(onResponse: @escaping @Sendable (String, String?, NotificationFocusPayload) -> Void) {
        self.onResponse = onResponse
        super.init()
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let listOnly = (notification.request.content.userInfo["hudPrimary"] as? Bool) == true
        completionHandler(listOnly ? [.list] : [.banner, .list, .sound])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        if let payload = NotificationFocusPayload(userInfo: response.notification.request.content.userInfo) {
            let userText = (response as? UNTextInputNotificationResponse)?.userText
            onResponse(response.actionIdentifier, userText, payload)
        }
        completionHandler()
    }
}

enum HostPreset: String {
    case cloud = "https://engram.ani.computer"
    case local = "http://127.0.0.1:8787"
    case custom

    func origin(customHost: String) -> String? {
        guard self == .custom else { return rawValue }
        let value = customHost.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URLComponents(string: value, encodingInvalidCharacters: false),
              let host = url.host?.lowercased(), !host.isEmpty,
              let scheme = url.scheme?.lowercased(),
              scheme == "https" || (scheme == "http" && ["localhost", "127.0.0.1", "[::1]"].contains(host)),
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              url.path.isEmpty || url.path == "/",
              url.port.map({ (1...65535).contains($0) }) ?? true else { return nil }
        return value.hasSuffix("/") ? String(value.dropLast()) : value
    }
}

@MainActor
final class DaemonController: ObservableObject {
    @Published var overview: AdminOverview?
    @Published var lastMessage: String = "Checking local hub..."
    @Published var isBusy: Bool = false
    @Published var busyHarness: String?
    @Published var busyApprovalId: String?
    @Published var selectedHostPreset: HostPreset = .cloud
    @Published var customHost = ""
    var signInHost: String? { selectedHostPreset.origin(customHost: customHost) }
    @Published var ruleInput: String = ""
    @Published var compiledRule: CompiledRulePreview?
    @Published var isCompilingRule: Bool = false
    @Published var ruleError: String?
    @Published var showDelegateComposer: Bool = false
    @Published var delegatePrompt: String = ""
    @Published var delegateSphere: String = "work"
    @Published var delegateCwd: String = ""
    @Published var delegateTargetId: String = ""
    @Published var taskSelectedFolders: [String: String] = [:]
    @Published var customFolders: [WorkspaceFolderEntry] = []
    @Published var isLaunchingHandoff: Bool = false
    @Published var busyTaskId: String?
    @Published var expandedSteerApprovalIds: Set<String> = []
    @Published var approvalSteerNotes: [String: String] = [:]
    @Published var approvalSaveRules: Set<String> = []
    @Published var dismissedApprovalIds: Set<String> = []
    @Published var expandedSteerSessionIds: Set<String> = []
    @Published var expandedSessionGroups: Set<String> = []
    @Published var sessionSteerNotes: [String: String] = [:]
    @Published var sessionSaveRules: Set<String> = []
    @Published var busySessionSteerId: String?
    @Published var hubBootPhase: HubBootPhase = .idle
    @Published var showRemotePairingCard: Bool = false
    @Published var remoteStatus: RemoteStatusResponse?
    @Published var isRemoteBusy: Bool = false
    @Published var remoteError: String?
    @Published private(set) var remotePollError: String?
    let pendingPairPermissions = PendingPairPermissions()
    let remoteCapsStore = RemoteCapsStore()
    @Published var remoteWrapStatus: RemoteWrapStatus?
    @Published var isWrapBusy = false
    @Published var wrapError: String?
    @Published var remoteSyncNotice: String?
    @Published var revokingDeviceIds: Set<String> = []

    private var remotePollID: UUID?
    private var wrapGeneration: UInt64 = 0
    private var wrapRetryTarget: Bool?

    typealias RemoteReply = @MainActor (Int, Data?, Error?) -> Void
    typealias RemoteRequest = @MainActor (String, String, [String: Any]?, @escaping RemoteReply) -> Void
    private lazy var remoteAdmin: RemoteRequest = { [weak self] method, path, body, reply in
        self?.sendAdmin(method: method, path: path, body: body) { code, data, error in
            Task { @MainActor in reply(code, data, error) }
        }
    }

    private var daemonProcess: Process?
    private var spawnedDaemon: Bool = false
    private var pollTimer: Timer?
    private var remotePollTimer: Timer?
    private var tickCount: Int = 0
    private var isRefreshingOverview: Bool = false
    private var consecutiveOverviewFailures: Int = 0
    private var bootGeneration: Int = 0
    private var seenLaunchedDrainIds = Set<String>()
    private var notificationBridge: AlertNotificationBridge?
    private var hudController: AlertHUDController?
    private var notifiedPendingDeviceId: String?
    private var seenRemoteAlertKeys = Set<String>()
    private var activeNotifiedKeys = Set<String>()
    private var recentRemoteAlertsByKey: [String: ApprovalEntry] = [:]
    private var hasSeededInitialAlerts = false
    private let port: Int = 41937

    private static var isRunningInsideAppBundle: Bool {
        Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil
    }

    // An injected remote transport can run without launching the daemon or notification UI.
    init(remoteAdmin: @escaping RemoteRequest) {
        self.remoteAdmin = remoteAdmin
    }

    init() {
        if Self.isRunningInsideAppBundle {
            let bridge = AlertNotificationBridge { [weak self] actionId, userText, payload in
                Task { @MainActor in
                    self?.handleNotificationResponse(actionIdentifier: actionId, userText: userText, payload: payload)
                }
            }
            self.notificationBridge = bridge
            let center = UNUserNotificationCenter.current()
            center.delegate = bridge
            let openAction = UNNotificationAction(
                identifier: NotificationActionId.open,
                title: "Jump to Agent",
                options: [.foreground]
            )
            let replyAction = UNTextInputNotificationAction(
                identifier: NotificationActionId.reply,
                title: "Reply & Steer",
                options: [],
                textInputButtonTitle: "Send",
                textInputPlaceholder: "Queue a reply or steering note..."
            )
            let dismissAction = UNNotificationAction(
                identifier: NotificationActionId.dismiss,
                title: "Dismiss",
                options: []
            )
            let approveAction = UNNotificationAction(
                identifier: NotificationActionId.approve,
                title: "Approve",
                options: []
            )
            let denyAction = UNNotificationAction(
                identifier: NotificationActionId.deny,
                title: "Deny",
                options: [.destructive]
            )
            let questionCategory = UNNotificationCategory(
                identifier: NotificationActionId.questionCategory,
                actions: [openAction, replyAction, dismissAction],
                intentIdentifiers: [],
                options: []
            )
            let permissionCategory = UNNotificationCategory(
                identifier: NotificationActionId.permissionCategory,
                actions: [approveAction, denyAction, openAction, replyAction],
                intentIdentifiers: [],
                options: []
            )
            center.setNotificationCategories([questionCategory, permissionCategory])
            center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
        }
        let hud = AlertHUDController(
            pendingPairPermissions: pendingPairPermissions,
            onApprove: { [weak self] item, steer in
                guard let self else { return }
                if let steer, !steer.isEmpty {
                    self.approvalSteerNotes[item.id] = steer
                }
                self.resolveApproval(item, decision: "approve")
            },
            onDeny: { [weak self] item, steer in
                guard let self else { return }
                if let steer, !steer.isEmpty {
                    self.approvalSteerNotes[item.id] = steer
                }
                self.resolveApproval(item, decision: "deny")
            },
            onSelectOption: { [weak self] item, opt in
                guard let self else { return }
                self.resolveApproval(item, decision: opt.decision, openedAgent: false, optionId: opt.id)
            },
            onReply: { [weak self] item, note in
                guard let self else { return }
                if item.hasInteractiveQuestionOptions {
                    self.resolveApproval(item, decision: "approve", openedAgent: false, optionId: "custom", answerText: note)
                } else {
                    self.approvalSteerNotes[item.id] = note
                    self.resolveApproval(item, decision: "dismiss", openedAgent: false)
                }
            },
            onJump: { [weak self] item in
                guard let self else { return }
                if item.isQuestion {
                    self.openAgentAndResolve(item, fromNotification: true)
                } else {
                    self.focusAgent(
                        harness: item.harness,
                        cwd: item.cwd,
                        project: item.project,
                        sessionId: item.sessionId,
                        requestId: item.rawId,
                        terminal: item.terminal,
                        label: item.agentLabel,
                        fromNotification: true
                    )
                }
            },
            onDismiss: { [weak self] item in
                guard let self else { return }
                self.dismissedApprovalIds.insert(item.id)
                if item.isQuestion {
                    self.resolveApproval(item, decision: "dismiss")
                }
            },
            onConfirmPair: { [weak self] mask in
                self?.confirmRemotePairing(capsMask: mask)
            },
            onCancelPair: { [weak self] in
                self?.cancelRemotePairing()
            }
        )
        self.hudController = hud
        probeAndStartIfNeeded(userInitiated: false)
        pollTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.timerTick()
            }
        }
    }

    deinit {
        pollTimer?.invalidate()
        remotePollTimer?.invalidate()
        if spawnedDaemon, let proc = daemonProcess, proc.isRunning {
            proc.terminate()
        }
    }

    private func timerTick() {
        tickCount += 1
        if hubBootPhase.isActive || isRefreshingOverview {
            return
        }
        let pendingFlow = overview?.deviceAuth?.status == "pending"
        let draining = overview?.pendingDrains.contains {
            $0.status == "waiting_for_checkpoint" || $0.status == "launching"
        } ?? false
        let hasLiveActivity = !(overview?.approvals.filter { $0.isRemoteControl }.isEmpty ?? true)
            || !(overview?.activeSessions.isEmpty ?? true)
            || (overview?.cloudSyncing ?? false)
        if pendingFlow || draining || hasLiveActivity || tickCount % 2 == 0 {
            refreshOverview()
        }
    }

    private func hubToken() -> String? {
        let dataDir: URL = {
            if let explicit = ProcessInfo.processInfo.environment["ENGRAMD_DATA_DIR"], !explicit.isEmpty {
                return URL(fileURLWithPath: explicit)
            }
            return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".local/share/engram")
        }()
        let tokenFile = dataDir.appendingPathComponent("hub.token")
        return try? String(contentsOf: tokenFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func locateBinary(_ name: String) -> URL? {
        if let bundled = Bundle.main.executableURL?.deletingLastPathComponent().appendingPathComponent(name),
           FileManager.default.isExecutableFile(atPath: bundled.path) {
            return bundled
        }
        let home = FileManager.default.homeDirectoryForCurrentUser
        let candidates = [
            home.appendingPathComponent(".local/bin/\(name)"),
            URL(fileURLWithPath: "/usr/local/bin/\(name)"),
            URL(fileURLWithPath: "/opt/homebrew/bin/\(name)"),
        ]
        return candidates.first { FileManager.default.isExecutableFile(atPath: $0.path) }
    }

    func cancelHubStartup() {
        bootGeneration += 1
        withAnimation(.easeOut(duration: 0.2)) {
            hubBootPhase = .idle
        }
        lastMessage = "Local hub paused"
    }

    func probeAndStartIfNeeded(userInitiated: Bool = true) {
        if hubBootPhase.isActive && !userInitiated { return }
        bootGeneration += 1
        let gen = bootGeneration
        withAnimation(.spring(response: 0.32, dampingFraction: 0.82)) {
            hubBootPhase = .checking
        }
        lastMessage = "Checking local hub…"

        guard let url = URL(string: "http://127.0.0.1:\(port)/health") else {
            hubBootPhase = .failed("Invalid local hub URL.")
            return
        }
        var req = URLRequest(url: url, timeoutInterval: 1.5)
        req.httpMethod = "GET"
        URLSession.shared.dataTask(with: req) { [weak self] data, resp, _ in
            Task { @MainActor in
                guard let self, self.bootGeneration == gen else { return }
                let ok = (resp as? HTTPURLResponse)?.statusCode == 200 && data != nil
                if ok {
                    withAnimation(.spring(response: 0.3, dampingFraction: 0.85)) {
                        self.hubBootPhase = .loadingWorkspace
                    }
                    self.lastMessage = "Loading agents & workspace…"
                    self.refreshOverview(force: true, bootGen: gen)
                } else {
                    withAnimation(.spring(response: 0.3, dampingFraction: 0.85)) {
                        self.hubBootPhase = .launching
                    }
                    self.lastMessage = "Starting local hub…"
                    if let launchErr = self.startDaemonIfNeeded() {
                        withAnimation(.easeOut(duration: 0.2)) {
                            self.hubBootPhase = .failed(launchErr)
                        }
                        self.lastMessage = launchErr
                        return
                    }
                    self.waitForDaemonReady(attempt: 1, generation: gen)
                }
            }
        }.resume()
    }

    private func waitForDaemonReady(attempt: Int, generation: Int) {
        guard bootGeneration == generation else { return }
        let maxAttempts = 24
        if attempt > maxAttempts {
            let reason = "Local hub didn’t respond on port \(port). Try again or check ~/.local/share/engram/engramd.log."
            withAnimation(.easeOut(duration: 0.2)) {
                hubBootPhase = .failed(reason)
            }
            lastMessage = "Startup timed out"
            return
        }
        if spawnedDaemon, let proc = daemonProcess, !proc.isRunning {
            let status = proc.terminationStatus
            let reason = "engramd exited early (code \(status)). Check ~/.local/share/engram/engramd.log."
            withAnimation(.easeOut(duration: 0.2)) {
                hubBootPhase = .failed(reason)
            }
            lastMessage = "Local hub exited"
            return
        }
        withAnimation(.easeInOut(duration: 0.22)) {
            hubBootPhase = .waitingForSocket(attempt: attempt)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
            guard let self, self.bootGeneration == generation else { return }
            guard let url = URL(string: "http://127.0.0.1:\(self.port)/health") else { return }
            var req = URLRequest(url: url, timeoutInterval: 1.0)
            req.httpMethod = "GET"
            URLSession.shared.dataTask(with: req) { [weak self] data, resp, _ in
                Task { @MainActor in
                    guard let self, self.bootGeneration == generation else { return }
                    let ok = (resp as? HTTPURLResponse)?.statusCode == 200 && data != nil
                    if ok && (self.hubToken()?.isEmpty == false) {
                        withAnimation(.spring(response: 0.3, dampingFraction: 0.85)) {
                            self.hubBootPhase = .loadingWorkspace
                        }
                        self.lastMessage = "Loading agents & workspace…"
                        self.refreshOverview(force: true, bootGen: generation)
                    } else {
                        self.waitForDaemonReady(attempt: attempt + 1, generation: generation)
                    }
                }
            }.resume()
        }
    }

    @discardableResult
    func startDaemonIfNeeded() -> String? {
        if let proc = daemonProcess, proc.isRunning { return nil }
        guard let bin = locateBinary("engramd") else {
            let msg = "engramd binary not found in bundle or ~/.local/bin."
            lastMessage = msg
            return msg
        }
        let proc = Process()
        proc.executableURL = bin
        proc.arguments = ["serve", "--port", "\(port)"]
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            daemonProcess = proc
            spawnedDaemon = true
            lastMessage = "Starting local hub…"
            return nil
        } catch {
            let msg = "Could not start engramd: \(error.localizedDescription)"
            lastMessage = msg
            return msg
        }
    }

    private func sendAdmin(
        method: String,
        path: String,
        body: [String: Any]? = nil,
        completion: @escaping @Sendable (Int, Data?, Error?) -> Void
    ) {
        guard let url = URL(string: "http://127.0.0.1:\(port)\(path)") else { return }
        guard let token = hubToken(), !token.isEmpty else {
            let err = NSError(
                domain: "computer.ani.engram.hub",
                code: 401,
                userInfo: [NSLocalizedDescriptionKey: "Waiting for ~/.local/share/engram/hub.token"]
            )
            completion(0, nil, err)
            return
        }
        var req = URLRequest(url: url, timeoutInterval: path.hasPrefix("/admin/handoffs/") ? 18.0 : 10.0)
        req.httpMethod = method
        req.setValue(token, forHTTPHeaderField: "X-Engram-Hub-Token")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        }
        URLSession.shared.dataTask(with: req) { data, resp, error in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            completion(code, data, error)
        }.resume()
    }

    func refreshOverview(force: Bool = false, bootGen: Int? = nil) {
        if isRefreshingOverview && !force { return }
        isRefreshingOverview = true
        sendAdmin(method: "GET", path: "/admin/overview") { [weak self] code, data, error in
            Task { @MainActor in
                guard let self else { return }
                self.isRefreshingOverview = false
                if code == 200, let data, let decoded = try? JSONDecoder().decode(AdminOverview.self, from: data) {
                    self.consecutiveOverviewFailures = 0
                    // Periodic refreshes must leave a sign-in choice or draft in progress alone.
                    if let host = decoded.daemon.host, !host.isEmpty, host != self.overview?.daemon.host {
                        self.selectedHostPreset = HostPreset(rawValue: host) ?? .custom
                        if self.selectedHostPreset == .custom { self.customHost = host }
                    }
                    withAnimation(.spring(response: 0.34, dampingFraction: 0.86)) {
                        self.overview = decoded
                        if bootGen == nil || bootGen == self.bootGeneration {
                            self.hubBootPhase = .idle
                        }
                    }
                    let currentIds = Set(decoded.approvals.map(\.id))
                    self.dismissedApprovalIds = self.dismissedApprovalIds.intersection(currentIds)
                    self.syncAlertNotifications(for: decoded.approvals)
                    for d in decoded.pendingDrains where d.status == "launched" {
                        if !self.seenLaunchedDrainIds.contains(d.id) {
                            self.seenLaunchedDrainIds.insert(d.id)
                            if let p = d.resultPrompt, !p.isEmpty {
                                self.copyToPasteboard(p)
                            }
                            if let msg = d.resultMessage, !msg.isEmpty {
                                self.lastMessage = msg
                            }
                        }
                    }
                    if decoded.cloudSyncing {
                        let wsName = decoded.workspace?.name ?? "Edith"
                        self.lastMessage = "\(wsName) · Syncing…"
                    } else if decoded.daemon.companionLinked {
                        let wsName = decoded.workspace?.name ?? "Edith Workspace"
                        self.lastMessage = "\(wsName) · Live"
                    } else if decoded.deviceAuth?.status == "pending" {
                        self.lastMessage = "Waiting for browser approval (\(decoded.deviceAuth?.userCode ?? ""))"
                    } else if decoded.daemon.cloudConfigured {
                        self.lastMessage = "Link Mac for permissions & Spheres"
                    } else {
                        self.lastMessage = "Sign in to sync your workspace"
                    }
                } else {
                    self.consecutiveOverviewFailures += 1
                    let detail = error?.localizedDescription ?? (code > 0 ? "HTTP \(code)" : "Local hub unreachable")
                    if let bootGen, bootGen == self.bootGeneration {
                        withAnimation(.easeOut(duration: 0.2)) {
                            self.hubBootPhase = .failed(detail)
                        }
                        self.lastMessage = "Startup failed: \(detail)"
                    } else if self.overview == nil || self.consecutiveOverviewFailures >= 3 {
                        withAnimation(.easeOut(duration: 0.2)) {
                            self.overview = nil
                        }
                        self.lastMessage = "Hub offline: \(detail)"
                    }
                }
            }
        }
    }

    func startDeviceSignIn(host: String, connectAll: Bool = true) {
        isBusy = true
        lastMessage = "Starting browser sign-in..."
        sendAdmin(method: "POST", path: "/admin/device/start", body: [
            "host": host,
            "connectAll": connectAll,
        ]) { [weak self] code, data, _ in
            Task { @MainActor in
                guard let self else { return }
                self.isBusy = false
                if code == 200,
                   let data,
                   let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let flow = json["deviceAuth"] as? [String: Any],
                   let uriStr = flow["verificationUriComplete"] as? String,
                   let uri = URL(string: uriStr) {
                    NSWorkspace.shared.open(uri)
                    self.refreshOverview()
                } else {
                    self.lastMessage = "Could not start sign-in (HTTP \(code))"
                }
            }
        }
    }

    func connectAgent(_ harness: String) {
        busyHarness = harness
        sendAdmin(method: "POST", path: "/admin/agents/connect", body: ["harness": harness]) { [weak self] code, _, _ in
            Task { @MainActor in
                guard let self else { return }
                self.busyHarness = nil
                self.lastMessage = code == 200 ? "Connected \(harness)" : "Could not connect \(harness)"
                self.refreshOverview()
            }
        }
    }

    func connectAllInstalled() {
        isBusy = true
        sendAdmin(method: "POST", path: "/admin/agents/connect", body: ["allInstalled": true]) { [weak self] code, _, _ in
            Task { @MainActor in
                guard let self else { return }
                self.isBusy = false
                self.lastMessage = code == 200 ? "Connected detected agents" : "Failed connecting agents"
                self.refreshOverview()
            }
        }
    }

    func disconnectAgent(_ harness: String) {
        busyHarness = harness
        sendAdmin(method: "POST", path: "/admin/agents/disconnect", body: ["harness": harness, "revokeToken": true]) { [weak self] code, _, _ in
            Task { @MainActor in
                guard let self else { return }
                self.busyHarness = nil
                self.lastMessage = code == 200 ? "Disconnected \(harness)" : "Could not disconnect \(harness)"
                self.refreshOverview()
            }
        }
    }

    func updateScope(connectionId: String, tokenName: String?, accessMode: String, spheres: [String]) {
        var payload: [String: Any] = [
            "connectionId": connectionId,
            "accessMode": accessMode,
            "spheres": spheres,
        ]
        if let tokenName, !tokenName.isEmpty {
            payload["tokenName"] = tokenName
        }
        sendAdmin(method: "POST", path: "/admin/permissions/scope", body: payload) { [weak self] code, _, _ in
            Task { @MainActor in
                guard let self else { return }
                if code == 200 {
                    self.lastMessage = "Permissions updated"
                    self.refreshOverview()
                } else {
                    self.lastMessage = "Could not save permissions (HTTP \(code))"
                }
            }
        }
    }

    func previewRule() {
        let nl = ruleInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !nl.isEmpty else { return }
        isCompilingRule = true
        ruleError = nil
        sendAdmin(method: "POST", path: "/admin/policies/compile", body: ["nl": nl]) { [weak self] code, data, _ in
            Task { @MainActor in
                guard let self else { return }
                self.isCompilingRule = false
                if code == 200, let data, let decoded = try? JSONDecoder().decode(CompileRuleResponse.self, from: data) {
                    self.compiledRule = CompiledRulePreview(
                        sourceNl: nl,
                        backTranslation: decoded.backTranslation,
                        ir: decoded.ir,
                        toggles: decoded.toggles
                    )
                } else if let data,
                          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let err = obj["error"] as? String {
                    self.ruleError = err
                } else {
                    self.ruleError = "Could not compile rule."
                }
            }
        }
    }

    func saveCompiledRule() {
        guard let rule = compiledRule else { return }
        isCompilingRule = true
        let irData = try? JSONEncoder().encode(rule.ir)
        let togglesData = try? JSONEncoder().encode(rule.toggles)
        let irObj = irData.flatMap { try? JSONSerialization.jsonObject(with: $0) } ?? [:]
        let togglesObj = togglesData.flatMap { try? JSONSerialization.jsonObject(with: $0) } ?? [:]
        let payload: [String: Any] = [
            "sourceNl": rule.sourceNl,
            "ir": irObj,
            "toggles": togglesObj,
            "backTranslation": rule.backTranslation,
            "confirmed": true,
            "enabled": true,
        ]
        sendAdmin(method: "POST", path: "/admin/policies/save", body: payload) { [weak self] code, _, _ in
            Task { @MainActor in
                guard let self else { return }
                self.isCompilingRule = false
                if code < 300 {
                    self.compiledRule = nil
                    self.ruleInput = ""
                    self.lastMessage = "Scoping rule enabled"
                    self.refreshOverview()
                } else {
                    self.ruleError = "Could not enable rule (HTTP \(code))"
                }
            }
        }
    }

    func resolveApproval(
        _ item: ApprovalEntry,
        decision: String,
        openedAgent: Bool = false,
        optionId: String? = nil,
        answerText: String? = nil
    ) {
        if item.isQuestion && decision == "dismiss" {
            dismissedApprovalIds.insert(item.id)
        }
        if Self.isRunningInsideAppBundle {
            let center = UNUserNotificationCenter.current()
            center.removeDeliveredNotifications(withIdentifiers: [item.stableAlertKey])
            center.removePendingNotificationRequests(withIdentifiers: [item.stableAlertKey])
            activeNotifiedKeys.remove(item.stableAlertKey)
        }
        hudController?.dismiss(alertKey: item.stableAlertKey)
        busyApprovalId = item.id
        var payload: [String: Any] = [
            "kind": item.kind,
            "id": item.rawId,
            "decision": decision,
        ]
        if let optionId, !optionId.isEmpty {
            payload["optionId"] = optionId
        }
        if let answerText, !answerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["answerText"] = answerText.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if openedAgent {
            payload["openedAgent"] = true
        }
        if let target = item.targetSphere, !target.isEmpty {
            payload["targetSphere"] = target
        }
        if let digest = item.operationDigest, !digest.isEmpty {
            payload["operationDigest"] = digest
        }
        let steer = (approvalSteerNotes[item.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !steer.isEmpty {
            payload["steeringNote"] = steer
            if approvalSaveRules.contains(item.id) {
                payload["rememberRule"] = true
            }
        }
        sendAdmin(method: "POST", path: "/admin/approvals/resolve", body: payload) { [weak self] code, _, _ in
            Task { @MainActor in
                guard let self else { return }
                self.busyApprovalId = nil
                if code < 300 {
                    self.approvalSteerNotes.removeValue(forKey: item.id)
                    self.approvalSaveRules.remove(item.id)
                    self.expandedSteerApprovalIds.remove(item.id)
                    if !openedAgent {
                        self.lastMessage = !steer.isEmpty ? "Decision + steering sent" : "Decision saved"
                    }
                } else {
                    self.dismissedApprovalIds.remove(item.id)
                    self.lastMessage = "Could not apply decision"
                }
                self.refreshOverview()
            }
        }
    }

    func openAgentAndResolve(_ item: ApprovalEntry, fromNotification: Bool = false) {
        if item.isQuestion {
            resolveApproval(item, decision: "dismiss", openedAgent: true)
        }
        focusAgent(
            harness: item.harness,
            cwd: item.cwd,
            project: item.project,
            sessionId: item.sessionId,
            requestId: item.rawId,
            terminal: item.terminal,
            label: item.agentLabel,
            fromNotification: fromNotification
        )
        if NSApp.keyWindow != nil {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                NSApp.keyWindow?.close()
            }
        }
    }

    func steerActiveSession(_ session: ActiveSessionEntry) {
        let note = (sessionSteerNotes[session.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !note.isEmpty else { return }
        busySessionSteerId = session.id
        var payload: [String: Any] = [
            "runtime": session.runtime,
            "repoKey": session.repoKey,
            "project": session.repoName,
            "note": note,
            "rememberRule": sessionSaveRules.contains(session.id),
        ]
        if let sid = session.sessionId, !sid.isEmpty {
            payload["sessionId"] = sid
        }
        sendAdmin(method: "POST", path: "/admin/sessions/steer", body: payload) { [weak self] code, _, _ in
            Task { @MainActor in
                guard let self else { return }
                self.busySessionSteerId = nil
                if code < 300 {
                    self.sessionSteerNotes.removeValue(forKey: session.id)
                    self.sessionSaveRules.remove(session.id)
                    self.expandedSteerSessionIds.remove(session.id)
                    self.lastMessage = "Steering queued for \(session.label)"
                } else {
                    self.lastMessage = "Could not queue steering note"
                }
                self.refreshOverview()
            }
        }
    }

    func dismissActiveSession(_ session: ActiveSessionEntry) {
        if let ov = overview {
            overview = ov.replacingActiveSessions(ov.activeSessions.filter { $0.id != session.id })
        }
        var payload: [String: Any] = [
            "repoKey": session.repoKey,
            "runtime": session.runtime,
        ]
        if let sid = session.sessionId, !sid.isEmpty {
            payload["sessionId"] = sid
        }
        sendAdmin(method: "POST", path: "/admin/sessions/dismiss", body: payload) { [weak self] _, _, _ in
            Task { @MainActor in
                self?.refreshOverview()
            }
        }
    }

    func clearWaitingSessions() {
        if let ov = overview {
            overview = ov.replacingActiveSessions(ov.activeSessions.filter { $0.effectiveState != "waiting" })
        }
        sendAdmin(method: "POST", path: "/admin/sessions/dismiss", body: ["mode": "waiting"]) { [weak self] _, _, _ in
            Task { @MainActor in
                self?.refreshOverview()
            }
        }
    }

    @discardableResult
    private func activateLocalTargetApp(
        appPath: String?,
        appName: String?,
        hostPid: Int?,
        focusUrl: String?,
        harness: String?
    ) -> Bool {
        if let rawUrl = focusUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawUrl.isEmpty,
           rawUrl.lowercased().hasPrefix("warp://"),
           let url = URL(string: rawUrl) {
            if NSWorkspace.shared.open(url) {
                return true
            }
        }

        if let pid = hostPid, pid > 1,
           let running = NSRunningApplication(processIdentifier: pid_t(pid)),
           !running.isTerminated {
            let bundlePath = running.bundleURL?.path ?? ""
            if !isSelfEngramHost(appPath: bundlePath, appName: running.localizedName) {
                return running.activate(options: [.activateAllWindows])
            }
        }

        var candidatePath: String?
        if let p = appPath?.trimmingCharacters(in: .whitespacesAndNewlines),
           p.hasPrefix("/"), p.hasSuffix(".app"),
           FileManager.default.fileExists(atPath: p),
           !isSelfEngramHost(appPath: p, appName: appName) {
            candidatePath = p
        }

        if candidatePath == nil {
            let nameKey = (appName ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            switch nameKey {
            case "warp", "warpterminal": candidatePath = "/Applications/Warp.app"
            case "ghostty", "xterm-ghostty": candidatePath = "/Applications/Ghostty.app"
            case "iterm", "iterm2", "iterm.app": candidatePath = "/Applications/iTerm.app"
            case "terminal", "apple_terminal": candidatePath = "/System/Applications/Utilities/Terminal.app"
            case "wezterm": candidatePath = "/Applications/WezTerm.app"
            case "kitty": candidatePath = "/Applications/kitty.app"
            case "cursor": candidatePath = "/Applications/Cursor.app"
            case "visual studio code", "vs code", "vscode", "code": candidatePath = "/Applications/Visual Studio Code.app"
            case "windsurf": candidatePath = "/Applications/Windsurf.app"
            case "zed": candidatePath = "/Applications/Zed.app"
            case "antigravity": candidatePath = "/Applications/Antigravity.app"
            case "grok bot", "grokbot": candidatePath = "/Applications/Grok Bot.app"
            case "claude", "claude desktop": candidatePath = "/Applications/Claude.app"
            case "chatgpt": candidatePath = "/Applications/ChatGPT.app"
            default: break
            }
        }

        if candidatePath == nil {
            let hKey = (harness ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            switch hKey {
            case "antigravity", "agy": candidatePath = "/Applications/Antigravity.app"
            case "cursor": candidatePath = "/Applications/Cursor.app"
            case "vscode", "copilot": candidatePath = "/Applications/Visual Studio Code.app"
            case "windsurf": candidatePath = "/Applications/Windsurf.app"
            case "zed": candidatePath = "/Applications/Zed.app"
            case "grok-bot", "grokbot", "grok": candidatePath = "/Applications/Grok Bot.app"
            case "claude-desktop": candidatePath = "/Applications/Claude.app"
            case "chatgpt": candidatePath = "/Applications/ChatGPT.app"
            default: break
            }
        }

        guard let resolvedPath = candidatePath,
              FileManager.default.fileExists(atPath: resolvedPath),
              !isSelfEngramHost(appPath: resolvedPath, appName: appName) else {
            return false
        }

        let appURL = URL(fileURLWithPath: resolvedPath)
        if let bundleId = Bundle(url: appURL)?.bundleIdentifier,
           let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first(where: { !$0.isTerminated }) {
            if running.activate(options: [.activateAllWindows]) {
                return true
            }
        }

        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        NSWorkspace.shared.openApplication(at: appURL, configuration: config, completionHandler: nil)
        return true
    }

    func focusAgent(
        harness: String?,
        cwd: String?,
        project: String?,
        sessionId: String?,
        requestId: String?,
        terminal: TerminalFocusInfo?,
        label: String? = nil,
        fromNotification: Bool = false
    ) {
        let immediateActivated = activateLocalTargetApp(
            appPath: terminal?.hostAppPath,
            appName: terminal?.hostAppName ?? terminal?.termProgram,
            hostPid: terminal?.hostPid,
            focusUrl: terminal?.focusUrl,
            harness: harness
        )
        var payload: [String: Any] = [:]
        if let h = harness, !h.isEmpty { payload["harness"] = h }
        if let c = cwd, !c.isEmpty { payload["cwd"] = c }
        if let p = project, !p.isEmpty { payload["project"] = p }
        if let sid = sessionId, !sid.isEmpty { payload["sessionId"] = sid }
        if let rid = requestId, !rid.isEmpty { payload["id"] = rid }
        if let term = terminal {
            let dict = term.asDictionary
            if !dict.isEmpty { payload["terminal"] = dict }
        }
        sendAdmin(method: "POST", path: "/admin/focus-agent", body: payload) { [weak self] code, data, _ in
            var respFocusUrl: String?
            var respAppPath: String?
            var respTarget: String?
            if let data,
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                respFocusUrl = json["focusUrl"] as? String
                respAppPath = json["appPath"] as? String
                respTarget = json["target"] as? String
            }
            Task { @MainActor in
                guard let self else { return }
                if !immediateActivated || respFocusUrl != nil || respAppPath != nil || respTarget != nil {
                    self.activateLocalTargetApp(
                        appPath: respAppPath ?? terminal?.hostAppPath,
                        appName: respTarget ?? terminal?.hostAppName ?? terminal?.termProgram,
                        hostPid: terminal?.hostPid,
                        focusUrl: respFocusUrl ?? terminal?.focusUrl,
                        harness: harness
                    )
                }
                if fromNotification {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
                        self?.activateLocalTargetApp(
                            appPath: respAppPath ?? terminal?.hostAppPath,
                            appName: respTarget ?? terminal?.hostAppName ?? terminal?.termProgram,
                            hostPid: terminal?.hostPid,
                            focusUrl: respFocusUrl ?? terminal?.focusUrl,
                            harness: harness
                        )
                    }
                }
                if code < 300 {
                    let who = respTarget ?? label ?? harness ?? "agent"
                    self.lastMessage = "Focused \(who)"
                } else if !immediateActivated {
                    self.lastMessage = "Could not focus window"
                }
            }
        }
    }

    private func handleNotificationResponse(
        actionIdentifier: String,
        userText: String?,
        payload: NotificationFocusPayload
    ) {
        let cachedItem = overview?.approvals.first(where: { $0.stableAlertKey == payload.alertKey })
            ?? recentRemoteAlertsByKey[payload.alertKey]

        switch actionIdentifier {
        case NotificationActionId.approve:
            resolveFromNotification(item: cachedItem, payload: payload, decision: "approve", steeringNote: nil)
        case NotificationActionId.deny:
            resolveFromNotification(item: cachedItem, payload: payload, decision: "deny", steeringNote: nil)
        case NotificationActionId.dismiss:
            resolveFromNotification(item: cachedItem, payload: payload, decision: "dismiss", steeringNote: nil)
        case NotificationActionId.reply:
            let trimmed = userText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !trimmed.isEmpty else { return }
            resolveFromNotification(item: cachedItem, payload: payload, decision: "steer", steeringNote: trimmed)
        default:
            handleNotificationClick(payload: payload)
        }
    }

    private func resolveFromNotification(
        item: ApprovalEntry?,
        payload: NotificationFocusPayload,
        decision: String,
        steeringNote: String?
    ) {
        if let item {
            if let note = steeringNote, !note.isEmpty {
                approvalSteerNotes[item.id] = note
            }
            resolveApproval(item, decision: decision)
        } else if !payload.rawId.isEmpty {
            var body: [String: Any] = [
                "kind": payload.kind,
                "id": payload.rawId,
                "decision": decision,
            ]
            if let target = payload.targetSphere, !target.isEmpty {
                body["targetSphere"] = target
            }
            if let digest = payload.operationDigest, !digest.isEmpty {
                body["operationDigest"] = digest
            }
            if let note = steeringNote, !note.isEmpty {
                body["steeringNote"] = note
            }
            sendAdmin(method: "POST", path: "/admin/approvals/resolve", body: body) { [weak self] code, _, _ in
                Task { @MainActor in
                    guard let self else { return }
                    if code < 300 {
                        self.lastMessage = steeringNote != nil ? "Steering sent" : "Decision saved"
                    }
                    self.refreshOverview()
                }
            }
        }
        if Self.isRunningInsideAppBundle {
            let center = UNUserNotificationCenter.current()
            center.removeDeliveredNotifications(withIdentifiers: [payload.alertKey])
            center.removePendingNotificationRequests(withIdentifiers: [payload.alertKey])
            activeNotifiedKeys.remove(payload.alertKey)
        }
        hudController?.dismiss(alertKey: payload.alertKey)
    }

    private func handleNotificationClick(payload: NotificationFocusPayload) {
        if let item = overview?.approvals.first(where: { $0.stableAlertKey == payload.alertKey })
            ?? recentRemoteAlertsByKey[payload.alertKey] {
            if item.isQuestion {
                openAgentAndResolve(item, fromNotification: true)
            } else {
                focusAgent(
                    harness: item.harness,
                    cwd: item.cwd,
                    project: item.project,
                    sessionId: item.sessionId,
                    requestId: item.rawId,
                    terminal: item.terminal,
                    label: item.agentLabel,
                    fromNotification: true
                )
                if NSApp.keyWindow != nil {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                        NSApp.keyWindow?.close()
                    }
                }
            }
            return
        }

        if payload.isQuestion && !payload.rawId.isEmpty {
            let resolvePayload: [String: Any] = [
                "kind": payload.kind,
                "id": payload.rawId,
                "decision": "dismiss",
                "openedAgent": true,
            ]
            sendAdmin(method: "POST", path: "/admin/approvals/resolve", body: resolvePayload) { [weak self] _, _, _ in
                Task { @MainActor in
                    self?.refreshOverview()
                }
            }
        }
        focusAgent(
            harness: payload.harness,
            cwd: payload.cwd,
            project: payload.project,
            sessionId: payload.sessionId,
            requestId: payload.rawId.isEmpty ? nil : payload.rawId,
            terminal: payload.terminalFocusInfo,
            label: payload.hostAppName ?? payload.agentLabel,
            fromNotification: true
        )
    }

    private func syncAlertNotifications(for approvals: [ApprovalEntry]) {
        let remoteAlerts = approvals.filter { $0.isRemoteControl && !dismissedApprovalIds.contains($0.id) }
        var liveKeys = Set<String>()
        let now = Date()

        for item in remoteAlerts {
            let key = item.stableAlertKey
            liveKeys.insert(key)
            recentRemoteAlertsByKey[key] = item
        }

        hudController?.reconcile(liveKeys: liveKeys)
        let notifStyle = UserDefaults.standard.string(forKey: "edith.notificationStyle") ?? "hud"
        let useHUD = notifStyle != "system"

        if Self.isRunningInsideAppBundle {
            let center = UNUserNotificationCenter.current()
            let resolvedKeys = activeNotifiedKeys.subtracting(liveKeys)
            if !resolvedKeys.isEmpty {
                let ids = Array(resolvedKeys)
                center.removeDeliveredNotifications(withIdentifiers: ids)
                center.removePendingNotificationRequests(withIdentifiers: ids)
                activeNotifiedKeys.subtract(resolvedKeys)
            }

            let isInitialSeed = !hasSeededInitialAlerts
            hasSeededInitialAlerts = true

            for item in remoteAlerts {
                let key = item.stableAlertKey
                if seenRemoteAlertKeys.contains(key) {
                    continue
                }
                seenRemoteAlertKeys.insert(key)
                if isInitialSeed {
                    if let created = item.createdDate, now.timeIntervalSince(created) > 120 {
                        continue
                    } else if item.createdDate == nil {
                        continue
                    }
                }

                if useHUD {
                    hudController?.present(item)
                    NSSound(named: NSSound.Name("Pop"))?.play()
                }

                let content = UNMutableNotificationContent()
                let trimmedLabel = item.agentLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let trimmedHarness = item.harness?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let who = !trimmedLabel.isEmpty ? trimmedLabel : (!trimmedHarness.isEmpty ? trimmedHarness : "Agent")
                if let proj = shortProjectLabel(item.project) {
                    content.title = "\(who) · \(proj)"
                } else {
                    content.title = who
                }

                let hostSuffix = item.hostAppLabel.map { " · \($0)" } ?? ""
                if item.isQuestion {
                    content.subtitle = "Question\(hostSuffix)"
                    let cleaned = MarkdownFormatter.notificationBody(item.subtitle, options: item.options, maxChars: 155)
                    content.body = cleaned.isEmpty ? "Open Edith or switch to your agent window." : cleaned
                } else {
                    let toolVerb = item.tool?.trimmingCharacters(in: .whitespacesAndNewlines)
                    let verb = (toolVerb.flatMap { $0.isEmpty ? nil : "Approve \($0)" }) ?? "Approval"
                    content.subtitle = "\(verb)\(hostSuffix)"
                    let cleaned = MarkdownFormatter.notificationCommandBody(
                        command: item.command,
                        summary: item.subtitle,
                        reason: item.reason,
                        maxChars: 155
                    )
                    content.body = cleaned.isEmpty ? "Review this permission request in Edith." : cleaned
                }

                content.threadIdentifier = item.sessionId ?? item.repoKey ?? shortProjectLabel(item.project) ?? who
                content.categoryIdentifier = item.isQuestion
                    ? NotificationActionId.questionCategory
                    : NotificationActionId.permissionCategory
                content.sound = useHUD ? nil : .default
                content.interruptionLevel = useHUD ? .passive : .active
                if let attachment = BrandLogoStore.shared.notificationAttachment(
                    harness: item.harness,
                    label: item.agentLabel,
                    uniqueId: key
                ) {
                    content.attachments = [attachment]
                }

                var info: [String: Any] = [
                    "alertKey": key,
                    "kind": item.kind,
                    "rawId": item.rawId,
                    "isQuestion": item.isQuestion,
                    "hudPrimary": useHUD,
                ]
                if let h = item.harness, !h.isEmpty { info["harness"] = h }
                if let c = item.cwd, !c.isEmpty { info["cwd"] = c }
                if let p = item.project, !p.isEmpty { info["project"] = p }
                if let s = item.sessionId, !s.isEmpty { info["sessionId"] = s }
                if let l = item.agentLabel, !l.isEmpty { info["agentLabel"] = l }
                if let d = item.operationDigest, !d.isEmpty { info["operationDigest"] = d }
                if let ts = item.targetSphere, !ts.isEmpty { info["targetSphere"] = ts }
                if let term = item.terminal {
                    for (tk, tv) in term.asDictionary {
                        info[tk] = tv
                    }
                }
                content.userInfo = info

                let req = UNNotificationRequest(identifier: key, content: content, trigger: nil)
                center.add(req, withCompletionHandler: nil)
                activeNotifiedKeys.insert(key)
            }
        } else {
            hasSeededInitialAlerts = true
            seenRemoteAlertKeys.formUnion(liveKeys)
        }

        if seenRemoteAlertKeys.count > 200 {
            seenRemoteAlertKeys = seenRemoteAlertKeys.intersection(liveKeys)
        }
        recentRemoteAlertsByKey = recentRemoteAlertsByKey.filter { liveKeys.contains($0.key) || activeNotifiedKeys.contains($0.key) }
    }

    func syncNow() {
        guard let url = URL(string: "http://127.0.0.1:\(port)/sync") else { return }
        isBusy = true
        var req = URLRequest(url: url, timeoutInterval: 15.0)
        req.httpMethod = "POST"
        if let token = hubToken(), !token.isEmpty {
            req.setValue(token, forHTTPHeaderField: "X-Engram-Hub-Token")
        }
        URLSession.shared.dataTask(with: req) { [weak self] _, _, _ in
            Task { @MainActor in
                self?.isBusy = false
                self?.lastMessage = "Queue synced"
                self?.refreshOverview(force: true)
            }
        }.resume()
    }

    func dismissFailedSync() {
        isBusy = true
        sendAdmin(method: "POST", path: "/admin/wal/dismiss-failed", body: [:]) { [weak self] _, _, _ in
            Task { @MainActor in
                self?.isBusy = false
                self?.lastMessage = "Cleared failed sync events"
                self?.refreshOverview(force: true)
            }
        }
    }

    func unlinkMac() {
        sendAdmin(method: "POST", path: "/admin/auth/unlink", body: [:]) { [weak self] _, _, _ in
            Task { @MainActor in
                self?.compiledRule = nil
                self?.refreshOverview()
            }
        }
    }

    func availableTargets(_ ov: AdminOverview) -> [HandoffTarget] {
        var targets: [HandoffTarget] = []
        for agent in ov.localAgents where agent.connected || agent.installed {
            guard agent.connected else { continue }
            targets.append(HandoffTarget(
                id: "local:\(agent.harness)",
                harness: agent.harness,
                label: agent.label,
                connectionId: agent.connectionId,
                tokenName: agent.tokenName,
                spheres: agent.spheres,
                canManageScope: agent.canManageScope,
                launchMode: agent.launchMode,
                promptAutoInjected: agent.promptAutoInjected,
                isLocal: true
            ))
        }
        for conn in ov.cloudConnections {
            let lower = (conn.harness ?? conn.displayName).lowercased()
            let hasChatGPTApp = FileManager.default.fileExists(atPath: "/Applications/ChatGPT.app")
            let hasClaudeApp = FileManager.default.fileExists(atPath: "/Applications/Claude.app")
            let (inferredMode, autoInjected): (String, Bool) = {
                if lower.contains("chatgpt") {
                    return hasChatGPTApp ? ("desktop_app", false) : ("web_prefill", true)
                }
                if lower.contains("claude") {
                    return hasClaudeApp ? ("desktop_app", false) : ("web_prefill", true)
                }
                return ("clipboard_only", false)
            }()
            targets.append(HandoffTarget(
                id: "cloud:\(conn.id)",
                harness: conn.harness,
                label: conn.displayName,
                connectionId: conn.id,
                tokenName: conn.kind == "token" ? conn.name : nil,
                spheres: conn.spheres,
                canManageScope: true,
                launchMode: inferredMode,
                promptAutoInjected: autoInjected,
                isLocal: false
            ))
        }
        return targets
    }

    func availableFolders(_ ov: AdminOverview) -> [WorkspaceFolderEntry] {
        var out: [WorkspaceFolderEntry] = []
        var seen = Set<String>()
        for f in customFolders + ov.recentWorkspaces {
            if seen.insert(f.path).inserted {
                out.append(f)
            }
        }
        return out
    }

    func isClearedForSphere(_ agentSpheres: [String], taskSphere: String) -> Bool {
        let granted = agentSpheres.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
        if granted.isEmpty || granted.contains("all") { return true }
        let target = taskSphere.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if target.isEmpty || target == "all" || target == "general" { return true }
        if granted.contains(target) { return true }
        if target.hasPrefix("project:") && granted.contains("projects") { return true }
        if target.hasPrefix("client:") && granted.contains("clients") { return true }
        if target.hasPrefix("sphere:") && granted.contains(String(target.dropFirst(7))) { return true }
        return false
    }

    func chooseFolder(onPicked: @escaping @MainActor (String) -> Void) {
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = "Select Project Folder"
        if panel.runModal() == .OK, let url = panel.url {
            let path = url.path
            let homePath = FileManager.default.homeDirectoryForCurrentUser.path
            let display = path.hasPrefix(homePath) ? "~" + String(path.dropFirst(homePath.count)) : path
            let entry = WorkspaceFolderEntry(
                path: path,
                label: url.lastPathComponent.isEmpty ? "Folder" : url.lastPathComponent,
                displayPath: display,
                repo: nil,
                branch: nil
            )
            customFolders.removeAll { $0.path == path }
            customFolders.insert(entry, at: 0)
            onPicked(path)
        }
    }

    func setPreferredTerminal(_ terminalId: String) {
        sendAdmin(method: "POST", path: "/admin/preferences/terminal", body: ["terminal": terminalId]) { [weak self] code, _, _ in
            Task { @MainActor in
                if code == 200 {
                    self?.lastMessage = "Terminal set to \(terminalId == "auto" ? "Auto" : terminalId.capitalized)"
                    self?.refreshOverview()
                }
            }
        }
    }

    func setAutoCaptureCommits(_ enabled: Bool) {
        sendAdmin(method: "POST", path: "/admin/preferences/autocapture", body: ["enabled": enabled]) { [weak self] code, _, _ in
            Task { @MainActor in
                if code == 200 {
                    self?.lastMessage = enabled ? "Git commit auto-capture enabled" : "Git commit auto-capture paused"
                    self?.refreshOverview()
                }
            }
        }
    }

    func setRemoteApprovalsEnabled(_ enabled: Bool) {
        sendAdmin(method: "POST", path: "/admin/preferences/remote-approvals", body: ["enabled": enabled]) { [weak self] code, _, _ in
            Task { @MainActor in
                if code == 200 {
                    self?.lastMessage = enabled ? "Remote permission prompts enabled" : "Remote permission prompts paused"
                    self?.refreshOverview()
                }
            }
        }
    }

    func copyToPasteboard(_ text: String) {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(text, forType: .string)
    }

    func copyPickUpPrompt(for task: HandoffTaskEntry) {
        let prompt: String
        if let tid = task.taskId, !tid.isEmpty {
            let cleanTitle = task.title.replacingOccurrences(of: "\"", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
            prompt = "Pick up my engram task \"\(cleanTitle)\" (\(tid)). Load it with resume_task, recheck the repo and tests, then keep going from its next step."
        } else {
            prompt = task.next.isEmpty ? task.objective : "\(task.title)\n\nNext step: \(task.next)"
        }
        copyToPasteboard(prompt)
        lastMessage = "Pick-up prompt copied (⌘V)"
    }

    func launchQuickDelegate(ov: AdminOverview) {
        let note = delegatePrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !note.isEmpty else { return }
        let targets = availableTargets(ov)
        let selectedTarget = targets.first { $0.id == delegateTargetId } ?? targets.first
        let folderPath = !delegateCwd.isEmpty ? delegateCwd : (availableFolders(ov).first?.path ?? "")
        let needsGrant = selectedTarget.map { !isClearedForSphere($0.spheres, taskSphere: delegateSphere) && $0.canManageScope } ?? false

        launchHandoff(
            taskId: nil,
            canvasId: nil,
            title: nil,
            objective: note,
            next: nil,
            project: nil,
            sphere: delegateSphere,
            cwd: folderPath,
            target: selectedTarget,
            grantSphere: needsGrant,
            clearQuickComposer: true
        )
    }

    func launchTaskHandoff(task: HandoffTaskEntry, target: HandoffTarget, cwd: String?, grantSphere: Bool) {
        launchHandoff(
            taskId: task.taskId,
            canvasId: task.canvasId,
            title: task.title,
            objective: nil,
            next: nil,
            project: task.project,
            sphere: task.sphere,
            cwd: cwd ?? taskSelectedFolders[task.id] ?? task.suggestedCwd ?? "",
            target: target,
            grantSphere: grantSphere,
            busyId: task.id
        )
    }

    private func launchHandoff(
        taskId: String?,
        canvasId: String?,
        title: String?,
        objective: String?,
        next: String?,
        project: String?,
        sphere: String,
        cwd: String,
        target: HandoffTarget?,
        grantSphere: Bool,
        clearQuickComposer: Bool = false,
        busyId: String? = nil
    ) {
        isLaunchingHandoff = true
        busyTaskId = busyId
        lastMessage = "Preparing handoff to \(target?.label ?? "agent")..."

        var payload: [String: Any] = [
            "sphere": sphere,
            "grantSphere": grantSphere,
        ]
        if let taskId, !taskId.isEmpty { payload["taskId"] = taskId }
        if let canvasId, !canvasId.isEmpty { payload["canvasId"] = canvasId }
        if let title, !title.isEmpty { payload["title"] = title }
        if let objective, !objective.isEmpty { payload["objective"] = objective }
        if let next, !next.isEmpty { payload["next"] = next }
        if let project, !project.isEmpty { payload["project"] = project }
        if !cwd.isEmpty { payload["cwd"] = cwd }
        if let target {
            if let harness = target.harness, !harness.isEmpty {
                payload["targetHarness"] = harness
            }
            payload["targetLabel"] = target.label
            if let cid = target.connectionId, !cid.isEmpty {
                payload["connectionId"] = cid
            }
            if let tn = target.tokenName, !tn.isEmpty {
                payload["tokenName"] = tn
            }
        }

        sendAdmin(method: "POST", path: "/admin/handoffs/launch", body: payload) { [weak self] code, data, _ in
            Task { @MainActor in
                guard let self else { return }
                self.isLaunchingHandoff = false
                self.busyTaskId = nil
                if code == 200,
                   let data,
                   let decoded = try? JSONDecoder().decode(HandoffLaunchResponse.self, from: data),
                   decoded.ok {
                    if decoded.status == "draining" {
                        self.lastMessage = decoded.message
                        if clearQuickComposer {
                            self.delegatePrompt = ""
                            self.showDelegateComposer = false
                        }
                        self.refreshOverview()
                    } else {
                        if !decoded.prompt.isEmpty {
                            self.copyToPasteboard(decoded.prompt)
                        }
                        self.lastMessage = decoded.message
                        if clearQuickComposer {
                            self.delegatePrompt = ""
                            self.showDelegateComposer = false
                        }
                        self.refreshOverview()
                        if decoded.launchMethod != "clipboard_only" {
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                                NSApp.keyWindow?.close()
                            }
                        }
                    }
                } else if let data,
                          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let err = obj["error"] as? String {
                    self.lastMessage = err
                } else {
                    self.lastMessage = "Could not launch handoff (HTTP \(code))"
                }
            }
        }
    }

    func forceLaunchDrain(_ drainId: String) {
        isLaunchingHandoff = true
        lastMessage = "Launching next agent now..."
        sendAdmin(method: "POST", path: "/admin/handoffs/drain/force", body: ["drainId": drainId]) { [weak self] code, data, _ in
            Task { @MainActor in
                guard let self else { return }
                self.isLaunchingHandoff = false
                if code == 200,
                   let data,
                   let decoded = try? JSONDecoder().decode(HandoffLaunchResponse.self, from: data),
                   decoded.ok {
                    self.seenLaunchedDrainIds.insert(drainId)
                    if !decoded.prompt.isEmpty {
                        self.copyToPasteboard(decoded.prompt)
                    }
                    self.lastMessage = decoded.message
                    self.refreshOverview()
                    if decoded.launchMethod != "clipboard_only" {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                            NSApp.keyWindow?.close()
                        }
                    }
                } else {
                    self.lastMessage = "Could not force launch (HTTP \(code))"
                    self.refreshOverview()
                }
            }
        }
    }

    func cancelDrain(_ drainId: String) {
        sendAdmin(method: "POST", path: "/admin/handoffs/drain/cancel", body: ["drainId": drainId]) { [weak self] code, _, _ in
            Task { @MainActor in
                guard let self else { return }
                if code == 200 {
                    self.lastMessage = "Graceful handoff cancelled"
                }
                self.refreshOverview()
            }
        }
    }

    func consoleURL(hash: String? = nil) -> URL? {
        let rawHost = (overview?.daemon.host?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? overview!.daemon.host!.trimmingCharacters(in: .whitespacesAndNewlines)
            : signInHost ?? HostPreset.cloud.rawValue
        let trimmed = rawHost.hasSuffix("/") ? String(rawHost.dropLast()) : rawHost
        let appBase = trimmed.hasSuffix("/app") ? trimmed : "\(trimmed)/app"
        let full = hash.map { "\(appBase)#\($0)" } ?? appBase
        return URL(string: full)
    }

    func openConsole(hash: String? = nil) {
        if let url = consoleURL(hash: hash) {
            NSApp.keyWindow?.close()
            NSWorkspace.shared.open(url)
        }
    }

    func openExternalURL(_ string: String) {
        if let url = URL(string: string) {
            NSWorkspace.shared.open(url)
        }
    }

    func toggleRemotePairingCard() {
        showRemotePairingCard.toggle()
        if showRemotePairingCard {
            remoteError = nil
            refreshWrapStatus()
            refreshRemoteStatus()
        }
        updateRemotePolling()
    }

    private func updateRemotePolling() {
        remotePollTimer?.invalidate()
        remotePollTimer = nil
        let hasActiveOffer = remoteStatus?.activeOffer != nil
        guard showRemotePairingCard || hasActiveOffer else { return }
        remotePollTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.remotePollID == nil else { return }
                if self.remoteStatus?.activeOffer != nil || self.showRemotePairingCard {
                    self.refreshRemoteStatus()
                }
            }
        }
    }

    func refreshRemoteStatus() {
        // Explicit refreshes after a mutation supersede outstanding timer reads.
        let pollID = UUID()
        remotePollID = pollID
        let pollGen = remoteCapsStore.mutationGeneration
        let wrapGen = wrapGeneration
        remoteAdmin("GET", "/admin/remote/status", nil) { [weak self] code, data, err in
            guard let self, self.remotePollID == pollID else { return }
            self.remotePollID = nil
            guard code == 200, let data,
                  var decoded = try? JSONDecoder().decode(RemoteStatusResponse.self, from: data) else {
                self.remotePollError = self.remoteFailure(err, data, fallback: "Couldn’t check remote devices (HTTP \(code)).")
                return
            }
            // A temporary gateway error doesn't expire the current invitation.
            let offerID = decoded.activeOffer?.offerId
            if decoded.error?.isEmpty == false, decoded.pendingDevice == nil,
               let offerID, offerID == self.remoteStatus?.activeOffer?.offerId {
                decoded.pendingDevice = self.remoteStatus?.pendingDevice
            }
            self.remoteStatus = decoded
            self.remoteCapsStore.reconcilePolledDevices(decoded.devices, pollStartedGeneration: pollGen)
            let draft = self.pendingPairPermissions
            draft.syncPending(offerID: offerID, device: decoded.pendingDevice)
            let supported = decoded.canChoosePairPermissions
            if draft.supportsDeviceCaps != supported { draft.supportsDeviceCaps = supported }
            if let wrap = decoded.wrap, self.wrapGeneration == wrapGen, !self.isWrapBusy {
                self.applyWrapStatus(wrap)
            }
            if let pending = decoded.pendingDevice, let hud = self.hudController {
                hud.presentPendingPair(pending)
                if self.notifiedPendingDeviceId != pending.id {
                    self.notifiedPendingDeviceId = pending.id
                    self.showRemotePairingCard = true
                    NSSound(named: NSSound.Name("Glass"))?.play()
                }
            } else {
                self.notifiedPendingDeviceId = nil
                self.hudController?.clearPendingPair()
            }
            self.remotePollError = decoded.error
            self.updateRemotePolling()
        }
    }

    private func remoteFailure(_ error: Error?, _ data: Data?, fallback: String) -> String {
        if let error { return error.localizedDescription }
        guard let data, let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let message = object["error"] as? String, !message.isEmpty else { return fallback }
        if message == "not_found" { return "Update the local daemon to use this feature." }
        return RemoteCapabilities.friendlyErrorMessage(for: message)
    }

    func updateRemoteDeviceCaps(deviceId: String, capsMask: UInt16) {
        guard let status = remoteStatus, status.supportsDeviceCaps != false,
              let device = status.devices.first(where: { $0.id == deviceId }), !device.isEpaper,
              !revokingDeviceIds.contains(deviceId), !remoteCapsStore.isSaving(deviceId: deviceId),
              let current = remoteCapsStore.effectiveMask(for: device),
              current != capsMask,
              (current ^ capsMask) & ~(RemoteCapabilities.ptyWrite | RemoteCapabilities.spawn) == 0 else { return }
        let requestID = remoteCapsStore.beginSave(
            deviceId: deviceId, currentMask: current, targetMask: capsMask, currentRevision: device.capsRevision ?? 0
        )
        let body: [String: Any] = ["deviceId": deviceId, "capsMask": Int(capsMask)]
        remoteAdmin("POST", "/admin/remote/caps", body) { [weak self] code, data, error in
            guard let self else { return }
            if code == 200, let data,
               let response = try? JSONDecoder().decode(RemoteCapsUpdateResponse.self, from: data),
               response.ok, response.deviceId == deviceId,
               response.capsMask & ~RemoteCapabilities.remoteGrantable == 0,
               response.capsMask & RemoteCapabilities.view != 0 {
                self.remoteCapsStore.completeSave(
                    deviceId: deviceId, requestID: requestID, confirmedMask: response.capsMask,
                    revision: response.capsRevision, mirrored: response.mirrored
                )
            } else {
                let message = self.remoteFailure(error, data, fallback: "Couldn’t save permissions (HTTP \(code)).")
                self.remoteCapsStore.failSave(deviceId: deviceId, requestID: requestID, error: message)
                self.refreshRemoteStatus()
            }
        }
    }

    func refreshWrapStatus() {
        guard !isWrapBusy else { return }
        requestWrapStatus(target: nil)
    }

    func toggleAutoWrap(enabled: Bool) {
        guard !isWrapBusy else { return }
        requestWrapStatus(target: enabled)
    }

    func retryWrap() {
        if let target = wrapRetryTarget {
            toggleAutoWrap(enabled: target)
        } else {
            refreshWrapStatus()
        }
    }

    private func applyWrapStatus(_ status: RemoteWrapStatus) {
        if let error = status.error, !error.isEmpty {
            wrapError = RemoteCapabilities.friendlyErrorMessage(for: error)
        } else if status.ok == false || (status.agents == nil && status.enabled == nil) {
            wrapError = "Couldn’t verify auto-wrap settings."
        } else {
            remoteWrapStatus = status
            if wrapRetryTarget == nil { wrapError = nil }
        }
    }

    private func requestWrapStatus(target: Bool?) {
        wrapGeneration += 1
        let generation = wrapGeneration
        isWrapBusy = target != nil
        wrapError = nil
        wrapRetryTarget = nil
        let body: [String: Any]? = target.map { ["action": $0 ? "install" : "uninstall", "shellRc": true] }
        remoteAdmin(target == nil ? "GET" : "POST", "/admin/remote/wrap", body) { [weak self] code, data, error in
            guard let self, generation == self.wrapGeneration else { return }
            if target != nil { self.wrapGeneration += 1 }
            self.isWrapBusy = false
            if code == 200, let data, let status = try? JSONDecoder().decode(RemoteWrapStatus.self, from: data) {
                self.applyWrapStatus(status)
            } else {
                self.wrapError = self.remoteFailure(error, data, fallback: "Couldn’t check auto-wrap settings (HTTP \(code)).")
            }
            if self.wrapError != nil { self.wrapRetryTarget = target }
        }
    }

    func startRemotePairing() {
        guard !isRemoteBusy else { return }
        isRemoteBusy = true
        remoteError = nil
        remoteAdmin("POST", "/admin/remote/pair", [:]) { [weak self] code, data, err in
            guard let self else { return }
            self.isRemoteBusy = false
            if let err {
                self.remoteError = err.localizedDescription
                return
            }
            if code < 300 {
                if let data,
                   let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                   let pairingCode = obj["pairingCode"] as? String {
                    self.copyToPasteboard(pairingCode)
                    self.lastMessage = "Pairing code copied"
                }
                self.refreshRemoteStatus()
            } else if let data,
                      let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                      let msg = obj["error"] as? String {
                self.remoteError = msg
            } else {
                self.remoteError = "Could not create pairing offer (HTTP \(code))"
            }
        }
    }

    private func clearPendingPair() {
        pendingPairPermissions.reset()
        remoteStatus?.pendingDevice = nil
        remoteStatus?.activeOffer = nil
        notifiedPendingDeviceId = nil
        hudController?.clearPendingPair()
    }

    func confirmRemotePairing(capsMask: UInt16? = nil) {
        let draft = pendingPairPermissions
        guard !isRemoteBusy, !draft.submitting,
              let device = remoteStatus?.pendingDevice, device.id == draft.deviceID,
              draft.offerID == remoteStatus?.activeOffer?.offerId else { return }
        let offerID = draft.offerID
        let mask = capsMask ?? draft.selectedCapsMask
        guard mask == draft.selectedCapsMask else { return }
        isRemoteBusy = true
        draft.submitting = true
        draft.error = nil
        hudController?.setPendingPairBusy(true)
        remoteError = nil
        remoteAdmin("POST", "/admin/remote/confirm", ["capsMask": Int(mask)]) { [weak self] code, data, err in
            guard let self else { return }
            self.isRemoteBusy = false
            let sameDraft = draft.offerID == offerID && draft.deviceID == device.id
            if code == 200, let data,
               let response = try? JSONDecoder().decode(RemoteConfirmResponse.self, from: data), response.ok {
                self.remoteSyncNotice = response.syncNotice
                if self.remoteSyncNotice == nil, mask != RemoteCapabilities.baseline, response.capsMask == nil {
                    self.remoteSyncNotice = "Paired on this Mac. The daemon didn’t confirm the additional permissions."
                }
                self.lastMessage = self.remoteSyncNotice ?? "Device paired — connecting relay"
                if sameDraft { self.clearPendingPair() }
                self.refreshRemoteStatus()
            } else {
                let message = self.remoteFailure(err, data, fallback: "Couldn’t confirm device (HTTP \(code)).")
                if sameDraft && code != 409 {
                    draft.submitting = false
                    draft.error = message
                } else {
                    self.remoteError = message
                    if sameDraft { self.clearPendingPair() }
                    self.refreshRemoteStatus()
                }
            }
            self.hudController?.setPendingPairBusy(false)
        }
    }

    func cancelRemotePairing() {
        guard !isRemoteBusy else { return }
        isRemoteBusy = true
        let offerID = remoteStatus?.activeOffer?.offerId
        pendingPairPermissions.submitting = true
        hudController?.setPendingPairBusy(true)
        remoteError = nil
        remoteAdmin("POST", "/admin/remote/cancel", [:]) { [weak self] code, data, error in
            guard let self else { return }
            self.isRemoteBusy = false
            if self.remoteStatus?.activeOffer?.offerId == offerID {
                self.clearPendingPair()
            } else {
                self.hudController?.setPendingPairBusy(false)
            }
            if code != 200 {
                self.remoteError = self.remoteFailure(error, data, fallback: "Couldn’t cancel pairing (HTTP \(code)).")
            }
            self.refreshRemoteStatus()
        }
    }

    func revokeRemoteDevice(_ id: String) {
        guard !remoteCapsStore.isSaving(deviceId: id), revokingDeviceIds.insert(id).inserted else { return }
        remoteError = nil
        remoteAdmin("POST", "/admin/remote/revoke", ["deviceId": id]) { [weak self] code, data, err in
            guard let self else { return }
            self.revokingDeviceIds.remove(id)
            if code == 200 {
                self.lastMessage = "Device revoked"
                self.remoteStatus?.devices.removeAll { $0.id == id }
                self.refreshRemoteStatus()
            } else {
                self.remoteError = self.remoteFailure(err, data, fallback: "Couldn’t revoke device (HTTP \(code)).")
            }
        }
    }

    func shutdownForQuit() {
        pollTimer?.invalidate()
        remotePollTimer?.invalidate()
        if spawnedDaemon, let proc = daemonProcess, proc.isRunning {
            proc.terminate()
        }
        NSApplication.shared.terminate(nil)
    }
}

struct MenuBarPopoverView: View {
    @ObservedObject var controller: DaemonController
    @AppStorage("edith.appearance") private var appearanceRaw: String = AppAppearance.system.rawValue
    @AppStorage("edith.notificationStyle") private var notificationStyle: String = "hud"
    @State private var expandedId: String?
    @State private var showOtherTools: Bool = false
    @State private var showMemoryReview: Bool = false
    @State private var showAllAgentUsage: Bool = false

    private var appearance: AppAppearance {
        AppAppearance(rawValue: appearanceRaw) ?? .system
    }

    private var statusColor: Color {
        if controller.hubBootPhase.isActive { return Brand.accent }
        guard let ov = controller.overview, ov.ok else { return Brand.warning }
        return ov.daemon.walFailed > 0 ? Brand.warning : Brand.accent
    }

    private var statusLabel: String {
        if controller.hubBootPhase.isActive { return "Starting" }
        guard let ov = controller.overview, ov.ok else { return "Offline" }
        if ov.cloudSyncing { return "Syncing" }
        return ov.daemon.walFailed > 0 ? "Sync warning" : "Online"
    }

    private var detectedAgents: [LocalAgentEntry] {
        (controller.overview?.localAgents ?? []).filter { $0.installed || $0.connected }
    }

    private var undetectedAgents: [LocalAgentEntry] {
        (controller.overview?.localAgents ?? []).filter { !$0.installed && !$0.connected }
    }

    private var unconnectedDetectedCount: Int {
        detectedAgents.filter { !$0.connected || $0.connectionMode != "hub" }.count
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            headerSection
                .padding(.horizontal, 16)
                .padding(.top, 16)
                .padding(.bottom, 12)
                .fixedSize(horizontal: false, vertical: true)

            Rectangle()
                .fill(Brand.hairline)
                .frame(height: 1)

            ScrollView(.vertical, showsIndicators: true) {
                VStack(alignment: .leading, spacing: 14) {
                    if let ov = controller.overview {
                        let visibleApprovals = ov.approvals.filter { !controller.dismissedApprovalIds.contains($0.id) }
                        let remoteItems = visibleApprovals.filter { $0.isRemoteControl }
                        let reviewItems = visibleApprovals.filter { $0.isReview }
                        if !ov.daemon.companionLinked {
                            linkMacCard(ov)
                        }
                        if controller.showRemotePairingCard {
                            remotePairingCard
                        }
                        if !remoteItems.isEmpty {
                            approvalsSection(remoteItems)
                        }
                        if !ov.activeSessions.isEmpty {
                            activeSessionsSection(ov.activeSessions)
                        }
                        if !ov.agentUsage.isEmpty {
                            agentUsageSection(ov.agentUsage)
                        }
                        if !reviewItems.isEmpty {
                            memoryReviewSection(reviewItems)
                        }
                        if ov.daemon.companionLinked || ov.daemon.cloudConfigured {
                            handoffsSection(ov)
                        }
                        localAgentsSection(ov)
                        if !ov.cloudConnections.isEmpty {
                            cloudConnectionsSection(ov)
                        }
                        if ov.daemon.companionLinked {
                            quickRuleSection
                        }
                        quickJumpSection
                        if ov.daemon.walFailed > 0 {
                            syncIssueBanner(ov.daemon.walFailed)
                        }
                    } else {
                        offlineSection
                    }
                }
                .padding(14)
            }
            .frame(height: 490)
            .clipped()

            Rectangle()
                .fill(Brand.hairline)
                .frame(height: 1)

            footerSection
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(width: 392)
        .background(Brand.canvas)
        .foregroundStyle(Brand.ink)
        .preferredColorScheme(appearance.colorScheme)
    }

    private var headerSection: some View {
        HStack(spacing: 10) {
            ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(
                        LinearGradient(
                            colors: [
                                Color(red: 0.102, green: 0.251, blue: 0.180),
                                Color(red: 0.055, green: 0.075, blue: 0.075)
                            ],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        )
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(Color(red: 0.21, green: 0.40, blue: 0.31).opacity(0.65), lineWidth: 1)
                    )
                EdithMarkShape()
                    .fill(Color(red: 0.965, green: 0.973, blue: 0.969), style: FillStyle(eoFill: true))
                    .frame(width: 19, height: 19)
            }
            .frame(width: 32, height: 32)

            VStack(alignment: .leading, spacing: 2) {
                Text("Edith")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Brand.ink)
                Text(controller.lastMessage)
                    .font(.system(size: 11))
                    .foregroundStyle(Brand.muted)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            Spacer()

            Button {
                withAnimation(.easeOut(duration: 0.14)) {
                    controller.toggleRemotePairingCard()
                }
            } label: {
                let anyConnected = controller.remoteStatus?.devices.contains(where: { $0.connected }) == true
                Image(systemName: "iphone.and.arrow.forward")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(controller.showRemotePairingCard || anyConnected ? Brand.accent : Brand.muted)
                    .frame(width: 26, height: 26)
                    .background(controller.showRemotePairingCard ? Brand.accent.opacity(0.14) : Brand.raised)
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .strokeBorder(controller.showRemotePairingCard ? Brand.accent.opacity(0.45) : Brand.hairline, lineWidth: 1)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .buttonStyle(.plain)
            .help("Pair phone or browser for remote control")
            .accessibilityLabel("Pair phone or browser")

            Button {
                let next = notificationStyle == "hud" ? "system" : "hud"
                notificationStyle = next
            } label: {
                Image(systemName: notificationStyle == "hud" ? "macwindow.badge.plus" : "bell")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(Brand.muted)
                    .frame(width: 26, height: 26)
                    .background(Brand.raised)
                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Brand.hairline, lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .buttonStyle(.plain)
            .help(notificationStyle == "hud" ? "Notifications: Floating Edith HUD + Notification Center sidebar (click for macOS banners)" : "Notifications: macOS banners (click for Floating Edith HUD)")
            .accessibilityLabel(notificationStyle == "hud" ? "Switch to macOS banners" : "Switch to Floating Edith HUD")

            Button {
                appearanceRaw = appearance.next.rawValue
            } label: {
                Image(systemName: appearance.symbolName)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(Brand.muted)
                    .frame(width: 26, height: 26)
                    .background(Brand.raised)
                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Brand.hairline, lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .buttonStyle(.plain)
            .help(appearance.helpText)
            .accessibilityLabel(appearance.helpText)

            HStack(spacing: 4) {
                LivePulseDot(
                    color: statusColor,
                    size: 6,
                    active: controller.hubBootPhase.isActive
                        || (controller.overview?.ok == true && (controller.overview?.daemon.walFailed ?? 0) == 0)
                )
                Text(statusLabel)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(statusColor)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(statusColor.opacity(0.1))
            .overlay(Capsule().strokeBorder(statusColor.opacity(0.28), lineWidth: 1))
            .clipShape(Capsule())
        }
    }

    private var remotePairingCard: some View {
        let status = controller.remoteStatus
        let devices = status?.devices ?? []
        let connectedCount = devices.filter { $0.connected }.count
        let showingFlow = status?.pendingDevice != nil || status?.activeOffer != nil
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                LivePulseDot(color: connectedCount > 0 ? Brand.accent : Brand.muted, size: 6, active: connectedCount > 0)
                Text("Remote devices")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Brand.ink)
                if connectedCount > 0 {
                    Text("\(connectedCount) live")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(Brand.accent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Brand.accent.opacity(0.12), in: Capsule())
                }
                Spacer()
                if !devices.isEmpty && !showingFlow {
                    Button {
                        controller.startRemotePairing()
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "plus")
                                .font(.system(size: 9.5, weight: .bold))
                            Text(controller.isRemoteBusy ? "Pairing…" : "Pair")
                                .font(.system(size: 11, weight: .medium))
                        }
                        .foregroundStyle(Brand.ink)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Brand.raised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(Brand.hairline, lineWidth: 1)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(controller.isRemoteBusy || (status?.hasCredentials == false))
                }
                Button {
                    withAnimation(.easeOut(duration: 0.14)) {
                        controller.toggleRemotePairingCard()
                    }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(Brand.muted)
                        .frame(width: 22, height: 22)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close remote devices")
            }

            if let notice = controller.remoteSyncNotice {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(notice)
                        .font(.system(size: 11, weight: .medium))
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    Button {
                        controller.remoteSyncNotice = nil
                    } label: {
                        Image(systemName: "xmark").font(.system(size: 10))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss sync notice")
                }
                .foregroundStyle(Brand.warning)
                .padding(8)
                .background(Brand.canvas, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(Brand.warning.opacity(0.35), lineWidth: 1))
            }

            if let pending = status?.pendingDevice {
                VStack(alignment: .leading, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("\(pending.label) wants to pair")
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(Brand.ink)
                            .lineLimit(1)
                            .help(pending.label)
                        Text("Confirm on this Mac to grant encrypted remote access.")
                            .font(.system(size: 11))
                            .foregroundStyle(Brand.muted)
                    }
                    PendingPairControls(permissions: controller.pendingPairPermissions, isDisabled: controller.isRemoteBusy)
                    HStack(spacing: 6) {
                        Button {
                            controller.confirmRemotePairing()
                        } label: {
                            Text(controller.isRemoteBusy ? "Confirming…" : "Confirm & Connect")
                                .font(.system(size: 11.5, weight: .semibold))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 6)
                                .background(Brand.accent)
                                .foregroundStyle(Brand.accentInk)
                                .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .disabled(controller.isRemoteBusy)
                        Button {
                            controller.cancelRemotePairing()
                        } label: {
                            Text("Cancel")
                                .font(.system(size: 11.5, weight: .medium))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(Brand.raised)
                                .foregroundStyle(Brand.ink)
                                .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(Brand.hairline, lineWidth: 1))
                                .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .disabled(controller.isRemoteBusy)
                    }
                }
                .padding(10)
                .background(Brand.canvas, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(Brand.accent.opacity(0.45), lineWidth: 1))
            } else if let offer = status?.activeOffer {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Scan on iPhone or enter this code:")
                        .font(.system(size: 11))
                        .foregroundStyle(Brand.muted)
                    HStack {
                        Spacer()
                        PairingQRCodeView(payload: offer.pairingCode)
                        Spacer()
                    }
                    .padding(.vertical, 2)
                    HStack(spacing: 6) {
                        Text(offer.pairingCode)
                            .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                            .foregroundStyle(Brand.ink)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .textSelection(.enabled)
                        Spacer()
                        Button {
                            controller.copyToPasteboard(offer.pairingCode)
                            controller.lastMessage = "Pairing code copied"
                        } label: {
                            Text("Copy")
                                .font(.system(size: 10.5, weight: .semibold))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(Brand.raised)
                                .foregroundStyle(Brand.ink)
                                .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(Brand.hairline, lineWidth: 1))
                                .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(7)
                    .background(Brand.surface)
                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Brand.hairline, lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))

                    HStack {
                        Text("Waiting for phone or browser…")
                            .font(.system(size: 10.5))
                            .foregroundStyle(Brand.muted)
                        Spacer()
                        Button("Cancel") {
                            controller.cancelRemotePairing()
                        }
                        .buttonStyle(.plain)
                        .disabled(controller.isRemoteBusy)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(Brand.muted)
                        .padding(.trailing, 8)
                        Button("Open Web") {
                            controller.openConsole(hash: "remote")
                        }
                        .buttonStyle(.plain)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(Brand.accent)
                    }
                }
                .padding(10)
                .background(Brand.canvas, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(Brand.hairline, lineWidth: 1))
            } else if devices.isEmpty {
                Button {
                    controller.startRemotePairing()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "qrcode")
                        Text(controller.isRemoteBusy ? "Generating code…" : "Pair Phone")
                    }
                    .font(.system(size: 11.5, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 7)
                    .background(Brand.accent)
                    .foregroundStyle(Brand.accentInk)
                    .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(controller.isRemoteBusy || (status?.hasCredentials == false))
            }

            ForEach(devices) { device in
                RemoteDeviceRow(
                    device: device,
                    store: controller.remoteCapsStore,
                    supportsDeviceCaps: status?.supportsDeviceCaps != false,
                    isRevoking: controller.revokingDeviceIds.contains(device.id),
                    onUpdate: { controller.updateRemoteDeviceCaps(deviceId: device.id, capsMask: $0) },
                    onRevoke: { controller.revokeRemoteDevice(device.id) }
                )
            }

            if let err = controller.remoteError ?? controller.remotePollError, !err.isEmpty {
                Text(err)
                    .font(.system(size: 10.5))
                    .foregroundStyle(Brand.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }

            RemoteWrapCard(
                status: controller.remoteWrapStatus,
                isBusy: controller.isWrapBusy,
                error: controller.wrapError,
                onToggle: controller.toggleAutoWrap,
                onRetry: controller.retryWrap
            )
        }
        .padding(12)
        .background(Brand.surface)
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(Brand.hairline, lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func linkMacCard(_ ov: AdminOverview) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let flow = ov.deviceAuth, flow.status == "pending" {
                HStack {
                    Text("Approve this Mac in your browser")
                        .font(.system(size: 12, weight: .semibold))
                    Spacer()
                    ProgressView().controlSize(.small)
                }
                HStack {
                    Text(flow.userCode)
                        .font(.system(size: 16, weight: .bold, design: .monospaced))
                        .foregroundStyle(Brand.accent)
                    Spacer()
                    Button("Open Browser") {
                        controller.openExternalURL(flow.verificationUriComplete)
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 11, weight: .medium))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(Brand.raised)
                    .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Brand.hairline, lineWidth: 1))
                }
            } else {
                Text("One-click setup")
                    .font(.system(size: 12, weight: .semibold))
                Text("Found \(detectedAgents.count) AI tools on this Mac. Sign in once in your browser to connect them and control compartments here.")
                    .font(.system(size: 11))
                    .foregroundStyle(Brand.muted)
                    .fixedSize(horizontal: false, vertical: true)

                HStack(spacing: 6) {
                    HostPill(title: "Edith Cloud", selected: controller.selectedHostPreset == .cloud) {
                        controller.selectedHostPreset = .cloud
                    }
                    HostPill(title: "Local :8787", selected: controller.selectedHostPreset == .local) {
                        controller.selectedHostPreset = .local
                    }
                    HostPill(title: "Custom", selected: controller.selectedHostPreset == .custom) {
                        controller.selectedHostPreset = .custom
                    }
                }
                .disabled(controller.isBusy)

                if controller.selectedHostPreset == .custom {
                    TextField("https://host.example.com", text: $controller.customHost)
                        .accessibilityLabel("Custom host URL")
                        .autocorrectionDisabled()
                        .disabled(controller.isBusy)
                    if !controller.customHost.isEmpty && controller.signInHost == nil {
                        Text("Enter an HTTPS host without credentials, path or query. HTTP works on localhost.")
                            .font(.system(size: 11))
                            .foregroundStyle(Brand.warning)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }

                Button {
                    if let host = controller.signInHost {
                        controller.startDeviceSignIn(host: host, connectAll: true)
                    }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "bolt.fill")
                        Text(controller.isBusy ? "Starting sign-in..." : "Sign in & Connect Mac")
                    }
                    .font(.system(size: 12, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 7)
                    .background(Brand.accent)
                    .foregroundStyle(Brand.accentInk)
                    .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(controller.isBusy || controller.signInHost == nil)
            }
        }
        .padding(10)
        .background(Brand.surface)
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(Brand.accent.opacity(0.32), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func approvalsSection(_ approvals: [ApprovalEntry]) -> some View {
        let hasPermission = approvals.contains { $0.isPermission }
        let hasQuestion = approvals.contains { $0.isQuestion }
        let sectionTone = (hasQuestion && !hasPermission) ? Brand.accent : Brand.warning
        let headerTitle = if hasPermission && hasQuestion {
            "NEEDS ATTENTION · \(approvals.count)"
        } else if hasPermission {
            "NEEDS APPROVAL · \(approvals.count)"
        } else if hasQuestion {
            "NEEDS YOUR INPUT · \(approvals.count)"
        } else {
            "NEEDS APPROVAL · \(approvals.count)"
        }
        return VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 5) {
                LivePulseDot(color: sectionTone, size: 5, active: true)
                Text(headerTitle)
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(sectionTone)
                Spacer()
            }

            ForEach(approvals.prefix(4)) { item in
                let steerOpen = controller.expandedSteerApprovalIds.contains(item.id)
                let saveRule = controller.approvalSaveRules.contains(item.id)
                RemoteAlertCard(
                    item: item,
                    steerOpen: steerOpen,
                    steerNote: Binding(
                        get: { controller.approvalSteerNotes[item.id] ?? "" },
                        set: { controller.approvalSteerNotes[item.id] = $0 }
                    ),
                    saveRule: saveRule,
                    isBusy: controller.busyApprovalId == item.id,
                    onGoToAgent: {
                        controller.openAgentAndResolve(item)
                    },
                    onFocusOnly: {
                        controller.focusAgent(
                            harness: item.harness,
                            cwd: item.cwd,
                            project: item.project,
                            sessionId: item.sessionId,
                            requestId: item.rawId,
                            terminal: item.terminal,
                            label: item.agentLabel
                        )
                    },
                    onOpenDetails: {
                        let hash = item.rawId.hasPrefix("ear_") ? "inbox?request=\(item.rawId)" : "inbox"
                        controller.openConsole(hash: hash)
                    },
                    onToggleSteer: {
                        withAnimation(.easeOut(duration: 0.14)) {
                            if steerOpen {
                                controller.expandedSteerApprovalIds.remove(item.id)
                            } else {
                                controller.expandedSteerApprovalIds.insert(item.id)
                            }
                        }
                    },
                    onSelectOption: { opt in
                        controller.approvalSteerNotes[item.id] = opt
                        withAnimation(.easeOut(duration: 0.14)) {
                            _ = controller.expandedSteerApprovalIds.insert(item.id)
                        }
                    },
                    onSelectNativeOption: { opt in
                        controller.resolveApproval(item, decision: opt.decision, openedAgent: false, optionId: opt.id)
                    },
                    onToggleSaveRule: {
                        if saveRule {
                            controller.approvalSaveRules.remove(item.id)
                        } else {
                            controller.approvalSaveRules.insert(item.id)
                        }
                    },
                    onResolve: { decision in
                        if item.hasInteractiveQuestionOptions && decision == "steer" {
                            let ans = (controller.approvalSteerNotes[item.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                            controller.resolveApproval(item, decision: "approve", openedAgent: false, optionId: "custom", answerText: ans)
                        } else {
                            controller.resolveApproval(item, decision: decision)
                        }
                    }
                )
            }
        }
    }

    private func memoryReviewSection(_ reviews: [ApprovalEntry]) -> some View {
        let quarantineCount = reviews.filter { $0.kind == "quarantine" }.count
        let proposalCount = reviews.count - quarantineCount
        let summaryParts: [String] = [
            quarantineCount > 0 ? "\(quarantineCount) quarantined" : nil,
            proposalCount > 0 ? "\(proposalCount) \(proposalCount == 1 ? "proposal" : "proposals")" : nil,
        ].compactMap { $0 }
        let summaryText = summaryParts.isEmpty ? "\(reviews.count) pending" : summaryParts.joined(separator: " · ")

        return VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.easeOut(duration: 0.14)) {
                    showMemoryReview.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: quarantineCount > 0 ? "shield.lefthalf.filled" : "tray.full")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(quarantineCount > 0 ? Brand.warning : Brand.muted)
                    Text("MEMORY REVIEW")
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .foregroundStyle(Brand.muted)
                    Text("· \(summaryText)")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(quarantineCount > 0 ? Brand.warning : Brand.ink)
                        .lineLimit(1)
                    Spacer()
                    Image(systemName: showMemoryReview ? "chevron.up" : "chevron.down")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Brand.muted)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 7)
                .background(Brand.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .strokeBorder(quarantineCount > 0 ? Brand.warning.opacity(0.32) : Brand.hairline, lineWidth: 1)
                )
                .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .buttonStyle(.plain)

            if showMemoryReview {
                ForEach(reviews.prefix(6)) { item in
                    let isQuarantine = item.kind == "quarantine"
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            ProviderLogoMark(
                                harness: item.harness,
                                label: item.agentLabel,
                                size: 18,
                                isLive: false,
                                fallbackSymbol: isQuarantine ? "shield.lefthalf.filled" : "tray.full"
                            )
                            Text(item.agentLabel ?? (isQuarantine ? "Compartment Guard" : "Memory Review"))
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(isQuarantine ? Brand.warning : Brand.accent)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background((isQuarantine ? Brand.warning : Brand.accent).opacity(0.14))
                                .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                            if let badge = item.tool, !badge.isEmpty {
                                Text(badge)
                                    .font(.system(size: 9, weight: .medium, design: .monospaced))
                                    .foregroundStyle(Brand.muted)
                            }
                            Spacer()
                            if let age = item.relativeAge {
                                Text(age)
                                    .font(.system(size: 9, weight: .medium, design: .monospaced))
                                    .foregroundStyle(Brand.muted)
                            }
                        }

                        Text(item.title)
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(Brand.ink)

                        if let slug = item.project, !slug.isEmpty {
                            Text(slug)
                                .font(.system(size: 10, weight: .medium, design: .monospaced))
                                .foregroundStyle(Brand.accent)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }

                        Text(item.subtitle)
                            .font(.system(size: 11))
                            .foregroundStyle(Brand.muted)
                            .lineLimit(3)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(7)
                            .background(Brand.canvas)
                            .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Brand.hairline, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))

                        HStack(spacing: 6) {
                            Button("Approve") {
                                controller.resolveApproval(item, decision: "approve")
                            }
                            .buttonStyle(.plain)
                            .font(.system(size: 11, weight: .semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(Brand.accent)
                            .foregroundStyle(Brand.accentInk)
                            .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))

                            Button("Reject") {
                                controller.resolveApproval(item, decision: "reject")
                            }
                            .buttonStyle(.plain)
                            .font(.system(size: 11, weight: .medium))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(Brand.raised)
                            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Brand.hairline, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))

                            Button("Inspect") {
                                controller.openConsole(hash: "memory")
                            }
                            .buttonStyle(.plain)
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(Brand.muted)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Brand.raised)
                            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Brand.hairline, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))

                            Spacer()
                        }
                        .disabled(controller.busyApprovalId == item.id)
                    }
                    .padding(9)
                    .background(Brand.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder((isQuarantine ? Brand.warning : Brand.hairline).opacity(isQuarantine ? 0.35 : 1.0), lineWidth: 1)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }

                if reviews.count > 6 {
                    Button {
                        controller.openConsole(hash: "memory")
                    } label: {
                        Text("Open all \(reviews.count) in Edith Console →")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(Brand.accent)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 6)
                            .background(Brand.surface)
                            .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Brand.hairline, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func activeSessionsSection(_ sessions: [ActiveSessionEntry]) -> some View {
        let hasWorking = sessions.contains { $0.effectiveState == "working" }
        let hasWaiting = sessions.contains { $0.effectiveState == "waiting" }
        let hasNeedsAttention = sessions.contains { $0.effectiveState == "blocked" || $0.effectiveState == "waiting" }
        let dotColor = hasWorking ? Brand.accent : (hasNeedsAttention ? Brand.warning : Brand.muted)

        var grouped: [(key: String, items: [ActiveSessionEntry])] = []
        var groupIndex: [String: Int] = [:]
        for session in sessions {
            if let idx = groupIndex[session.groupKey] {
                grouped[idx].items.append(session)
            } else {
                groupIndex[session.groupKey] = grouped.count
                grouped.append((key: session.groupKey, items: [session]))
            }
        }

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
                LivePulseDot(color: dotColor, size: 5, active: hasWorking)
                Text("LIVE AGENTS (\(sessions.count))")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Brand.muted)
                Spacer()
                if hasWaiting {
                    Button {
                        withAnimation(.easeOut(duration: 0.14)) {
                            controller.clearWaitingSessions()
                        }
                    } label: {
                        Text("Clear waiting")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(Brand.muted)
                    }
                    .buttonStyle(.plain)
                    .help("Dismiss finished waiting sessions")
                }
            }

            ForEach(grouped.prefix(8), id: \.key) { group in
                let primary = group.items[0]
                let siblings = Array(group.items.dropFirst())
                let isGroupExpanded = controller.expandedSessionGroups.contains(group.key)

                renderActiveSessionCard(
                    primary,
                    siblingCount: siblings.count,
                    isGroupExpanded: isGroupExpanded,
                    onToggleGroup: {
                        withAnimation(.easeOut(duration: 0.14)) {
                            if isGroupExpanded {
                                controller.expandedSessionGroups.remove(group.key)
                            } else {
                                controller.expandedSessionGroups.insert(group.key)
                            }
                        }
                    }
                )

                if isGroupExpanded && !siblings.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(siblings) { sibling in
                            renderActiveSessionCard(
                                sibling,
                                siblingCount: 0,
                                isGroupExpanded: false,
                                onToggleGroup: {}
                            )
                        }
                    }
                    .padding(.leading, 10)
                }
            }
        }
    }

    @ViewBuilder
    private func renderActiveSessionCard(
        _ session: ActiveSessionEntry,
        siblingCount: Int,
        isGroupExpanded: Bool,
        onToggleGroup: @escaping () -> Void
    ) -> some View {
        let steerOpen = controller.expandedSteerSessionIds.contains(session.id)
        let noteText = controller.sessionSteerNotes[session.id] ?? ""
        let saveRule = controller.sessionSaveRules.contains(session.id)

        ActiveSessionCard(
            session: session,
            steerOpen: steerOpen,
            noteText: Binding(
                get: { controller.sessionSteerNotes[session.id] ?? "" },
                set: { controller.sessionSteerNotes[session.id] = $0 }
            ),
            saveRule: saveRule,
            isBusy: controller.busySessionSteerId == session.id,
            siblingCount: siblingCount,
            isGroupExpanded: isGroupExpanded,
            onToggleGroup: onToggleGroup,
            onDismiss: {
                withAnimation(.easeOut(duration: 0.14)) {
                    controller.dismissActiveSession(session)
                }
            },
            onFocus: {
                controller.focusAgent(
                    harness: session.runtime,
                    cwd: session.cwd,
                    project: session.repoName,
                    sessionId: session.sessionId,
                    requestId: nil,
                    terminal: session.terminal,
                    label: session.label
                )
            },
            onToggleSteer: {
                withAnimation(.easeOut(duration: 0.14)) {
                    if steerOpen {
                        controller.expandedSteerSessionIds.remove(session.id)
                    } else {
                        controller.expandedSteerSessionIds.insert(session.id)
                    }
                }
            },
            onToggleSaveRule: {
                if saveRule {
                    controller.sessionSaveRules.remove(session.id)
                } else {
                    controller.sessionSaveRules.insert(session.id)
                }
            },
            onSendSteer: {
                if !noteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    controller.steerActiveSession(session)
                }
            }
        )
    }

    private func agentUsageSection(_ items: [AgentUsageEntry]) -> some View {
        let visible = showAllAgentUsage ? items : Array(items.prefix(3))
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text("AGENT USAGE")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Brand.muted)
                Spacer()
                Button {
                    controller.openConsole(hash: "usage")
                } label: {
                    Text("Console")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(Brand.accent)
                }
                .buttonStyle(.plain)
            }

            ForEach(visible) { item in
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        ProviderLogoMark(harness: item.harness, label: item.label, size: 18, isLive: false)
                        Text(item.label)
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(Brand.ink)
                        if let plan = item.planType, !plan.isEmpty {
                            Text(plan.capitalized)
                                .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                                .foregroundStyle(Brand.muted)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(Brand.raised)
                                .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                        }
                        Spacer()
                        if let tok = item.formattedTodayTokens {
                            Text("Today \(tok)")
                                .font(.system(size: 10, design: .monospaced))
                                .foregroundStyle(Brand.muted)
                        }
                    }

                    if !item.windows.isEmpty {
                        ForEach(item.windows) { window in
                            VStack(alignment: .leading, spacing: 3) {
                                HStack {
                                    Text(window.shortLabel)
                                        .font(.system(size: 10.5, weight: .medium))
                                        .foregroundStyle(Brand.muted)
                                    Spacer()
                                    Text(window.formattedRemaining)
                                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(window.toneColor)
                                }
                                GeometryReader { geo in
                                    let ratio = max(0.0, min(1.0, window.remainingPercent / 100.0))
                                    ZStack(alignment: .leading) {
                                        Capsule()
                                            .fill(Brand.raised)
                                        Capsule()
                                            .fill(window.toneColor)
                                            .frame(width: max(ratio > 0 ? 4 : 0, geo.size.width * ratio))
                                    }
                                }
                                .frame(height: 4)
                                if let reset = window.resetSummary {
                                    Text(reset)
                                        .font(.system(size: 9.5))
                                        .foregroundStyle(Brand.muted)
                                }
                            }
                        }
                    } else if item.quotaSupported {
                        Text("Waiting for next turn in \(item.label)")
                            .font(.system(size: 10.5))
                            .foregroundStyle(Brand.muted)
                    } else {
                        Text("Quota not exposed")
                            .font(.system(size: 10.5))
                            .foregroundStyle(Brand.muted)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(Brand.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(Brand.hairline, lineWidth: 1)
                )
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            if items.count > 3 {
                Button {
                    withAnimation(.easeOut(duration: 0.14)) {
                        showAllAgentUsage.toggle()
                    }
                } label: {
                    Text(showAllAgentUsage ? "Show fewer" : "Show all (\(items.count))")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(Brand.muted)
                }
                .buttonStyle(.plain)
                .padding(.top, 2)
            }
        }
    }

    private func handoffsSection(_ ov: AdminOverview) -> some View {
        let targets = controller.availableTargets(ov)
        let folders = controller.availableFolders(ov)
        let selectedTarget = targets.first { $0.id == controller.delegateTargetId } ?? targets.first
        let selectedFolderPath = !controller.delegateCwd.isEmpty ? controller.delegateCwd : (folders.first?.path ?? "")
        let selectedFolderLabel = folders.first(where: { $0.path == selectedFolderPath })?.label ?? "Home folder"
        let needsGrant = selectedTarget.map { !controller.isClearedForSphere($0.spheres, taskSphere: controller.delegateSphere) } ?? false
        let showComposer = controller.showDelegateComposer || (ov.activeTasks.isEmpty && !targets.isEmpty)

        let activeDrains = ov.pendingDrains.filter {
            $0.status == "waiting_for_checkpoint" || $0.status == "launching"
        }

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text("TASKS & HANDOFFS")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Brand.muted)
                Spacer()
                if !ov.terminals.isEmpty {
                    let termEntries: [NativeMenuEntry] = [
                        .item(
                            title: "Auto (\(ov.terminals.first?.label ?? "Terminal"))",
                            checked: ov.preferredTerminal == "auto",
                            action: { controller.setPreferredTerminal("auto") }
                        ),
                        .divider,
                    ] + ov.terminals.map { term in
                        NativeMenuEntry.item(
                            title: term.label,
                            checked: ov.preferredTerminal == term.id,
                            action: { controller.setPreferredTerminal(term.id) }
                        )
                    } + [
                        .divider,
                        .item(
                            title: "Remote permission prompts",
                            checked: ov.remoteApprovalsEnabled,
                            action: { controller.setRemoteApprovalsEnabled(!ov.remoteApprovalsEnabled) }
                        ),
                        .item(
                            title: "Auto-capture git commits",
                            checked: ov.autoCaptureCommits,
                            action: { controller.setAutoCaptureCommits(!ov.autoCaptureCommits) }
                        ),
                    ]
                    NativeMenuButton(entries: { termEntries }) {
                        HStack(spacing: 4) {
                            Image(systemName: "terminal")
                                .font(.system(size: 9))
                            Text(ov.preferredTerminal == "auto" ? (ov.terminals.first?.label ?? "Terminal") : ov.preferredTerminal.capitalized)
                                .font(.system(size: 10, weight: .medium))
                            Image(systemName: "chevron.down")
                                .font(.system(size: 8))
                                .foregroundStyle(Brand.muted)
                        }
                        .foregroundStyle(Brand.ink)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Brand.raised)
                        .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Brand.hairline, lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                    }
                    .fixedSize()
                }
                Button {
                    withAnimation(.easeOut(duration: 0.16)) {
                        controller.showDelegateComposer.toggle()
                    }
                } label: {
                    Text(controller.showDelegateComposer ? "Close" : "+ Delegate")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(Brand.accent)
                }
                .buttonStyle(.plain)
            }

            ForEach(activeDrains) { drain in
                gracefulDrainBanner(drain)
            }

            if showComposer {
                VStack(alignment: .leading, spacing: 7) {
                    TextField("Delegate task (e.g. Run tests & deploy staging)", text: $controller.delegatePrompt)
                        .textFieldStyle(.plain)
                        .font(.system(size: 11))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .background(Brand.canvas)
                        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Brand.hairline, lineWidth: 1))
                        .onSubmit {
                            controller.launchQuickDelegate(ov: ov)
                        }

                    HStack(spacing: 5) {
                        NativeMenuButton(entries: {
                            var items: [NativeMenuEntry] = folders.map { folder in
                                .item(
                                    title: "\(folder.label) · \(folder.displayPath)",
                                    checked: selectedFolderPath == folder.path,
                                    action: { controller.delegateCwd = folder.path }
                                )
                            }
                            if !folders.isEmpty { items.append(.divider) }
                            items.append(.item(title: "Choose Folder…") {
                                controller.chooseFolder { picked in
                                    controller.delegateCwd = picked
                                }
                            })
                            items.append(.item(title: "Home folder", checked: selectedFolderPath.isEmpty) {
                                controller.delegateCwd = ""
                            })
                            return items
                        }) {
                            HStack(spacing: 4) {
                                Image(systemName: "folder")
                                    .font(.system(size: 9))
                                    .foregroundStyle(Brand.accent)
                                Text(selectedFolderLabel)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                Image(systemName: "chevron.down")
                                    .font(.system(size: 8))
                                    .foregroundStyle(Brand.muted)
                            }
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(Brand.ink)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 4)
                            .background(Brand.raised)
                            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Brand.hairline, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                        }
                        .fixedSize()

                        NativeMenuButton(entries: {
                            var items: [NativeMenuEntry] = ["work", "projects", "personal", "clients"].map { slug in
                                .item(
                                    title: slug.capitalized,
                                    checked: controller.delegateSphere == slug,
                                    action: { controller.delegateSphere = slug }
                                )
                            }
                            let custom = ov.spheres.filter { !["work", "projects", "personal", "clients"].contains($0.slug) }
                            if !custom.isEmpty {
                                items.append(.divider)
                                items.append(contentsOf: custom.map { sp in
                                    .item(
                                        title: sp.label ?? sp.slug,
                                        checked: controller.delegateSphere == sp.slug,
                                        action: { controller.delegateSphere = sp.slug }
                                    )
                                })
                            }
                            return items
                        }) {
                            HStack(spacing: 4) {
                                Image(systemName: "shield")
                                    .font(.system(size: 9))
                                    .foregroundStyle(Brand.accent)
                                Text(controller.delegateSphere)
                                    .lineLimit(1)
                                Image(systemName: "chevron.down")
                                    .font(.system(size: 8))
                                    .foregroundStyle(Brand.muted)
                            }
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(Brand.ink)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 4)
                            .background(Brand.raised)
                            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Brand.hairline, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                        }
                        .fixedSize()

                        Spacer()
                    }

                    HStack(spacing: 6) {
                        NativeMenuButton(entries: {
                            targets.map { t in
                                .item(
                                    title: "\(t.label) · \(t.actionCaption)",
                                    checked: selectedTarget?.id == t.id,
                                    action: { controller.delegateTargetId = t.id }
                                )
                            }
                        }) {
                            HStack(spacing: 4) {
                                Image(systemName: "arrow.triangle.branch")
                                    .font(.system(size: 9))
                                    .foregroundStyle(Brand.accent)
                                Text(selectedTarget?.label ?? "Select agent")
                                    .lineLimit(1)
                                Image(systemName: "chevron.down")
                                    .font(.system(size: 8))
                                    .foregroundStyle(Brand.muted)
                            }
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(Brand.ink)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(Brand.raised)
                            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Brand.hairline, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                        }
                        .fixedSize()

                        Spacer()

                        Button {
                            controller.launchQuickDelegate(ov: ov)
                        } label: {
                            HStack(spacing: 4) {
                                if controller.isLaunchingHandoff && controller.busyTaskId == nil {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    Image(systemName: "paperplane.fill")
                                        .font(.system(size: 9))
                                }
                                Text("Launch")
                                    .font(.system(size: 11, weight: .semibold))
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(Brand.accent)
                            .foregroundStyle(Brand.accentInk)
                            .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .disabled(
                            controller.isLaunchingHandoff
                            || controller.delegatePrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            || targets.isEmpty
                        )
                    }

                    if needsGrant, let target = selectedTarget {
                        Text(
                            target.canManageScope
                                ? "\(target.label) will be granted \(controller.delegateSphere) scope on Launch."
                                : "Note: \(target.label) is not scoped for \(controller.delegateSphere)."
                        )
                        .font(.system(size: 9.5))
                        .foregroundStyle(Brand.warning)
                    }
                }
                .padding(9)
                .background(Brand.surface)
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Brand.accent.opacity(0.28), lineWidth: 1))
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            if !ov.activeTasks.isEmpty {
                VStack(spacing: 6) {
                    ForEach(ov.activeTasks.prefix(4)) { task in
                        handoffTaskRow(task, ov: ov, targets: targets, folders: folders)
                    }
                }
            }
        }
    }

    private func gracefulDrainBanner(_ drain: PendingDrainEntry) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                ProviderLogoMark(harness: drain.sourceRuntime, label: drain.sourceLabel, size: 18, isLive: true)
                Image(systemName: "arrow.right")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(Brand.warning)
                ProviderLogoMark(harness: drain.targetHarness, label: drain.targetLabel, size: 18, isLive: drain.status == "launching")
                Text(
                    drain.status == "launching"
                        ? "Launching \(drain.targetLabel)…"
                        : "\(drain.sourceLabel) → \(drain.targetLabel)"
                )
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(Brand.ink)
                .lineLimit(1)
                Spacer()
                if drain.status == "waiting_for_checkpoint" {
                    Text("\(drain.remainingSecs)s")
                        .font(.system(size: 10, weight: .medium, design: .monospaced))
                        .foregroundStyle(Brand.warning)
                }
            }

            Text(
                drain.promptInjected
                    ? "Handoff directive sent via hook — waiting for final checkpoint_task."
                    : "Hook queued to ask \(drain.sourceLabel) to wrap up & save context on its next step."
            )
            .font(.system(size: 10))
            .foregroundStyle(Brand.muted)
            .fixedSize(horizontal: false, vertical: true)

            if drain.status == "waiting_for_checkpoint" {
                HStack(spacing: 6) {
                    Button {
                        controller.forceLaunchDrain(drain.id)
                    } label: {
                        Text("Launch now")
                            .font(.system(size: 10, weight: .semibold))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(Brand.accent)
                            .foregroundStyle(Brand.accentInk)
                            .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                    }
                    .buttonStyle(.plain)

                    Button {
                        controller.cancelDrain(drain.id)
                    } label: {
                        Text("Cancel")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(Brand.muted)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(Brand.raised)
                            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Brand.hairline, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                    }
                    .buttonStyle(.plain)

                    Spacer()
                }
            }
        }
        .padding(9)
        .background(Brand.surface)
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(Brand.warning.opacity(0.45), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func handoffTaskRow(
        _ task: HandoffTaskEntry,
        ov: AdminOverview,
        targets: [HandoffTarget],
        folders: [WorkspaceFolderEntry]
    ) -> some View {
        let chosenCwd = controller.taskSelectedFolders[task.id] ?? task.suggestedCwd ?? ""
        let chosenFolderLabel: String = {
            if let matched = folders.first(where: { $0.path == chosenCwd }) {
                return matched.label
            }
            if !chosenCwd.isEmpty {
                return URL(fileURLWithPath: chosenCwd).lastPathComponent
            }
            return task.project ?? "Folder"
        }()
        let clearedTargets = targets.filter { controller.isClearedForSphere($0.spheres, taskSphere: task.sphere) }
        let blockedTargets = targets.filter { !controller.isClearedForSphere($0.spheres, taskSphere: task.sphere) }

        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .center, spacing: 6) {
                Text(task.title)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(Brand.ink)
                    .lineLimit(1)
                Spacer()
                if let active = task.activeAgent, !active.isEmpty {
                    HStack(spacing: 4) {
                        ProviderLogoMark(harness: nil, label: active, size: 15, isLive: false)
                        LiveWaveformBars(color: Brand.accent, height: 7)
                        Text(active)
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(Brand.accent)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 5)
                    .padding(.vertical, 2)
                    .background(Brand.accent.opacity(0.11))
                    .overlay(RoundedRectangle(cornerRadius: 4, style: .continuous).strokeBorder(Brand.accent.opacity(0.28), lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                }
                Text(task.sphere)
                    .font(.system(size: 9, weight: .medium, design: .monospaced))
                    .foregroundStyle(Brand.accent)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1.5)
                    .background(Brand.accent.opacity(0.1))
                    .clipShape(RoundedRectangle(cornerRadius: 4))
            }

            if !task.next.isEmpty || !task.objective.isEmpty {
                Text(task.next.isEmpty ? task.objective : task.next)
                    .font(.system(size: 10))
                    .foregroundStyle(Brand.muted)
                    .lineLimit(2)
            }

            HStack(spacing: 6) {
                NativeMenuButton(entries: {
                    var items: [NativeMenuEntry] = folders.map { folder in
                        .item(
                            title: "\(folder.label) · \(folder.displayPath)",
                            checked: chosenCwd == folder.path,
                            action: { controller.taskSelectedFolders[task.id] = folder.path }
                        )
                    }
                    if !folders.isEmpty { items.append(.divider) }
                    items.append(.item(title: "Choose Folder…") {
                        controller.chooseFolder { picked in
                            controller.taskSelectedFolders[task.id] = picked
                        }
                    })
                    items.append(.item(title: "Home folder", checked: chosenCwd.isEmpty) {
                        controller.taskSelectedFolders[task.id] = ""
                    })
                    return items
                }) {
                    HStack(spacing: 4) {
                        Image(systemName: "folder")
                            .font(.system(size: 9))
                            .foregroundStyle(Brand.accent)
                        Text(chosenFolderLabel)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 8))
                            .foregroundStyle(Brand.muted)
                    }
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(Brand.ink)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 4)
                    .background(Brand.raised)
                    .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Brand.hairline, lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                }
                .fixedSize()

                if let assigned = task.assignedTo, !assigned.isEmpty {
                    Text("→ \(assigned)")
                        .font(.system(size: 9.5))
                        .foregroundStyle(Brand.muted)
                        .lineLimit(1)
                }

                Spacer()

                if controller.busyTaskId == task.id {
                    ProgressView().controlSize(.small)
                } else {
                    NativeMenuButton(entries: {
                        var items: [NativeMenuEntry] = []
                        if targets.isEmpty {
                            items.append(.item(title: "Connect an agent below first", disabled: true) {})
                        } else {
                            for target in clearedTargets {
                                items.append(.item(title: "\(target.label) — \(target.actionCaption)") {
                                    controller.launchTaskHandoff(
                                        task: task,
                                        target: target,
                                        cwd: chosenCwd.isEmpty ? nil : chosenCwd,
                                        grantSphere: false
                                    )
                                })
                            }
                            if !blockedTargets.isEmpty {
                                if !clearedTargets.isEmpty { items.append(.divider) }
                                for target in blockedTargets {
                                    let title = target.canManageScope
                                        ? "Grant \(task.sphere) & launch \(target.label)"
                                        : "\(target.label) (unscoped for \(task.sphere))"
                                    items.append(.item(title: title) {
                                        controller.launchTaskHandoff(
                                            task: task,
                                            target: target,
                                            cwd: chosenCwd.isEmpty ? nil : chosenCwd,
                                            grantSphere: target.canManageScope
                                        )
                                    })
                                }
                            }
                            items.append(.divider)
                        }
                        items.append(.item(title: "Copy pick-up prompt") {
                            controller.copyPickUpPrompt(for: task)
                        })
                        return items
                    }) {
                        HStack(spacing: 4) {
                            Text("Hand off")
                                .font(.system(size: 10, weight: .semibold))
                            Image(systemName: "chevron.down")
                                .font(.system(size: 8, weight: .bold))
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(Brand.accent)
                        .foregroundStyle(Brand.accentInk)
                        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                    }
                    .fixedSize()
                }
            }
        }
        .padding(9)
        .background(Brand.surface)
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Brand.hairline, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func localAgentsSection(_ ov: AdminOverview) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("ON THIS MAC")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Brand.muted)
                Spacer()
                if unconnectedDetectedCount > 0 {
                    Button {
                        controller.connectAllInstalled()
                    } label: {
                        Text("Connect all (\(unconnectedDetectedCount))")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(Brand.accent)
                    }
                    .buttonStyle(.plain)
                } else {
                    Text("\(detectedAgents.filter(\.connected).count)/\(detectedAgents.count) active")
                        .font(.system(size: 10))
                        .foregroundStyle(Brand.muted)
                }
            }

            if detectedAgents.isEmpty {
                Text("No AI coding apps or CLIs found yet.")
                    .font(.system(size: 11))
                    .foregroundStyle(Brand.muted)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Brand.surface)
                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Brand.hairline, lineWidth: 1))
            } else {
                let liveHarnesses = Set(ov.activeSessions.map { $0.runtime.lowercased() })
                VStack(spacing: 0) {
                    ForEach(Array(detectedAgents.enumerated()), id: \.element.id) { index, agent in
                        if index > 0 {
                            Divider().background(Brand.hairline)
                        }
                        localAgentRow(
                            agent,
                            spheres: ov.spheres,
                            companionLinked: ov.daemon.companionLinked,
                            isLive: liveHarnesses.contains(agent.harness.lowercased())
                        )
                    }
                }
                .background(Brand.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(Brand.hairline, lineWidth: 1)
                )
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            if !undetectedAgents.isEmpty {
                DisclosureGroup(isExpanded: $showOtherTools) {
                    VStack(spacing: 0) {
                        ForEach(Array(undetectedAgents.enumerated()), id: \.element.id) { idx, tool in
                            if idx > 0 {
                                Divider().background(Brand.hairline)
                            }
                            HStack(spacing: 8) {
                                ProviderLogoMark(
                                    harness: tool.harness,
                                    label: tool.label,
                                    size: 20,
                                    isLive: false,
                                    isMuted: true,
                                    fallbackSymbol: tool.iconSymbol
                                )
                                Text(tool.label)
                                    .font(.system(size: 11))
                                    .foregroundStyle(Brand.muted)
                                Spacer()
                                Button("Connect") {
                                    controller.connectAgent(tool.harness)
                                }
                                .buttonStyle(.plain)
                                .font(.system(size: 10, weight: .medium))
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(Brand.raised)
                                .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Brand.hairline, lineWidth: 1))
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                        }
                    }
                    .background(Brand.surface)
                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Brand.hairline, lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                } label: {
                    Text("Other supported tools (\(undetectedAgents.count))")
                        .font(.system(size: 10))
                        .foregroundStyle(Brand.muted)
                }
            }
        }
    }

    private func localAgentRow(_ agent: LocalAgentEntry, spheres: [SphereEntry], companionLinked: Bool, isLive: Bool = false) -> some View {
        let isExpanded = expandedId == "local:\(agent.harness)"
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                ProviderLogoMark(
                    harness: agent.harness,
                    label: agent.label,
                    size: 24,
                    isLive: isLive,
                    isMuted: !agent.connected,
                    fallbackSymbol: agent.iconSymbol
                )

                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 5) {
                        Text(agent.label)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(Brand.ink)
                            .lineLimit(1)
                        if isLive {
                            LiveSignalBadge(text: "Live")
                        }
                    }
                    Text(agentSubtitle(agent))
                        .font(.system(size: 10))
                        .foregroundStyle(Brand.muted)
                        .lineLimit(1)
                }

                Spacer()

                if controller.busyHarness == agent.harness {
                    ProgressView().controlSize(.small)
                } else if agent.connected && agent.connectionMode == "hub" {
                    Button {
                        controller.delegateTargetId = "local:\(agent.harness)"
                        withAnimation(.easeOut(duration: 0.16)) {
                            controller.showDelegateComposer = true
                        }
                    } label: {
                        Image(systemName: "paperplane")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(Brand.muted)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 4)
                            .background(Brand.raised)
                            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Brand.hairline, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help("Delegate task to \(agent.label)")

                    Button {
                        withAnimation(.easeOut(duration: 0.16)) {
                            expandedId = isExpanded ? nil : "local:\(agent.harness)"
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text(agent.accessMode == "read" ? "Read only" : "Permissions")
                                .font(.system(size: 10, weight: .medium))
                            Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                .font(.system(size: 9))
                        }
                        .foregroundStyle(Brand.accent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Brand.accent.opacity(0.1))
                        .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Brand.accent.opacity(0.28), lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                    }
                    .buttonStyle(.plain)
                } else {
                    Button(agent.connected ? "Switch to Hub" : "Connect") {
                        controller.connectAgent(agent.harness)
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(Brand.ink)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Brand.raised)
                    .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Brand.hairline, lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                }
            }
            .contentShape(Rectangle())
            .onTapGesture {
                if agent.connected && agent.connectionMode == "hub" {
                    withAnimation(.easeOut(duration: 0.16)) {
                        expandedId = isExpanded ? nil : "local:\(agent.harness)"
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)

            if isExpanded {
                VStack(alignment: .leading, spacing: 8) {
                    if companionLinked, let connId = agent.connectionId {
                        scopeEditor(
                            connectionId: connId,
                            tokenName: agent.tokenName,
                            currentMode: agent.accessMode,
                            currentSpheres: agent.spheres,
                            availableSpheres: spheres
                        )
                    } else if companionLinked {
                        Text("Reconnect once to bind a dedicated scoped token for this tool.")
                            .font(.system(size: 10))
                            .foregroundStyle(Brand.muted)
                    } else {
                        Text("Link your Mac above to edit compartment permissions inline.")
                            .font(.system(size: 10))
                            .foregroundStyle(Brand.muted)
                    }

                    HStack {
                        Button("Disconnect") {
                            controller.disconnectAgent(agent.harness)
                        }
                        .buttonStyle(.plain)
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(Brand.danger)
                        Spacer()
                        if !agent.connected || agent.connectionId == nil {
                            Button("Rebind token") {
                                controller.connectAgent(agent.harness)
                            }
                            .buttonStyle(.plain)
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(Brand.accent)
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.bottom, 9)
                .padding(.top, 2)
                .background(Brand.raised)
            }
        }
    }

    private func cloudConnectionsSection(_ ov: AdminOverview) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("CLOUD & WORKSPACE AGENTS")
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .foregroundStyle(Brand.muted)

            VStack(spacing: 0) {
                ForEach(Array(ov.cloudConnections.enumerated()), id: \.element.id) { index, conn in
                    if index > 0 {
                        Divider().background(Brand.hairline)
                    }
                    let isExpanded = expandedId == "cloud:\(conn.id)"
                    VStack(alignment: .leading, spacing: 0) {
                        HStack(spacing: 8) {
                            ProviderLogoMark(
                                harness: conn.harness,
                                label: conn.displayName,
                                size: 24,
                                isLive: false,
                                fallbackSymbol: conn.kind == "oauth" ? "globe" : "key.fill"
                            )
                            VStack(alignment: .leading, spacing: 1) {
                                Text(conn.displayName)
                                    .font(.system(size: 12, weight: .medium))
                                Text("\(conn.accessMode == "read" ? "Read only" : "Read & write") · \(sphereSummary(conn.spheres))")
                                    .font(.system(size: 10))
                                    .foregroundStyle(Brand.muted)
                            }
                            Spacer()
                            Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                .font(.system(size: 10))
                                .foregroundStyle(Brand.muted)
                        }
                        .contentShape(Rectangle())
                        .onTapGesture {
                            withAnimation(.easeOut(duration: 0.16)) {
                                expandedId = isExpanded ? nil : "cloud:\(conn.id)"
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)

                        if isExpanded {
                            scopeEditor(
                                connectionId: conn.id,
                                tokenName: conn.kind == "token" ? conn.name : nil,
                                currentMode: conn.accessMode,
                                currentSpheres: conn.spheres,
                                availableSpheres: ov.spheres
                            )
                            .padding(.horizontal, 10)
                            .padding(.bottom, 9)
                            .padding(.top, 2)
                            .background(Brand.raised)
                        }
                    }
                }
            }
            .background(Brand.surface)
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Brand.hairline, lineWidth: 1))
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
    }

    private func scopeEditor(
        connectionId: String,
        tokenName: String?,
        currentMode: String,
        currentSpheres: [String],
        availableSpheres: [SphereEntry]
    ) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                HostPill(title: "Read & write", selected: currentMode != "read") {
                    controller.updateScope(connectionId: connectionId, tokenName: tokenName, accessMode: "read_write", spheres: currentSpheres)
                }
                HostPill(title: "Read only", selected: currentMode == "read") {
                    controller.updateScope(connectionId: connectionId, tokenName: tokenName, accessMode: "read", spheres: currentSpheres)
                }
                Spacer()
            }

            let allSelected = currentSpheres.contains("all") || currentSpheres.isEmpty
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 74), spacing: 5)], alignment: .leading, spacing: 5) {
                SphereToggleChip(label: "All spheres", selected: allSelected) {
                    controller.updateScope(connectionId: connectionId, tokenName: tokenName, accessMode: currentMode, spheres: ["all"])
                }
                ForEach(availableSpheres) { sp in
                    let isOn = !allSelected && currentSpheres.contains(sp.slug)
                    SphereToggleChip(label: sp.label ?? sp.slug.capitalized, selected: isOn) {
                        var next: [String]
                        if allSelected {
                            next = [sp.slug]
                        } else if currentSpheres.contains(sp.slug) {
                            next = currentSpheres.filter { $0 != sp.slug }
                            if next.isEmpty { next = ["all"] }
                        } else {
                            next = currentSpheres.filter { $0 != "all" } + [sp.slug]
                        }
                        controller.updateScope(connectionId: connectionId, tokenName: tokenName, accessMode: currentMode, spheres: next)
                    }
                }
            }
        }
    }

    private var quickRuleSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("QUICK PRIVACY RULE")
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .foregroundStyle(Brand.muted)

            HStack(spacing: 6) {
                TextField("Never let Cursor read personal notes", text: $controller.ruleInput)
                    .textFieldStyle(.plain)
                    .font(.system(size: 11))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(Brand.surface)
                    .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Brand.hairline, lineWidth: 1))
                    .onSubmit {
                        controller.previewRule()
                    }

                Button(controller.isCompilingRule ? "..." : "Preview") {
                    controller.previewRule()
                }
                .buttonStyle(.plain)
                .font(.system(size: 11, weight: .medium))
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(Brand.surface)
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Brand.hairline, lineWidth: 1))
                .disabled(controller.isCompilingRule || controller.ruleInput.trimmingCharacters(in: .whitespaces).isEmpty)
            }

            if let err = controller.ruleError {
                Text(err)
                    .font(.system(size: 10))
                    .foregroundStyle(Brand.danger)
            }

            if let rule = controller.compiledRule {
                VStack(alignment: .leading, spacing: 6) {
                    Text(rule.backTranslation)
                        .font(.system(size: 11))
                        .foregroundStyle(Brand.ink)
                    HStack {
                        Button("Enable rule") {
                            controller.saveCompiledRule()
                        }
                        .buttonStyle(.plain)
                        .font(.system(size: 11, weight: .semibold))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(Brand.accent)
                        .foregroundStyle(Brand.accentInk)
                        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))

                        Button("Cancel") {
                            controller.compiledRule = nil
                        }
                        .buttonStyle(.plain)
                        .font(.system(size: 11))
                        .foregroundStyle(Brand.muted)
                    }
                }
                .padding(8)
                .background(Brand.surface)
                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Brand.accent.opacity(0.32), lineWidth: 1))
            }
        }
    }

    private var quickJumpSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("WORKSPACE")
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .foregroundStyle(Brand.muted)

            LazyVGrid(columns: [GridItem(.flexible(), spacing: 6), GridItem(.flexible(), spacing: 6)], spacing: 6) {
                QuickLinkButton(title: "Workboard", systemImage: "rectangle.3.group") {
                    controller.openConsole(hash: "workboard")
                }
                QuickLinkButton(title: "Activity", systemImage: "waveform.path.ecg") {
                    controller.openConsole(hash: "activity")
                }
                QuickLinkButton(title: "Memory", systemImage: "brain") {
                    controller.openConsole(hash: "memory")
                }
                QuickLinkButton(title: "Spheres", systemImage: "shield.lefthalf.filled") {
                    controller.openConsole(hash: "spheres")
                }
            }
        }
    }

    private func syncIssueBanner(_ failedCount: Int) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 11))
                .foregroundStyle(Brand.warning)
            Text("\(failedCount) \(failedCount == 1 ? "event" : "events") couldn’t sync")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(Brand.ink)
            Spacer()
            HStack(spacing: 6) {
                Button {
                    controller.syncNow()
                } label: {
                    Text(controller.isBusy ? "Retrying…" : "Retry")
                        .font(.system(size: 11, weight: .semibold))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(Brand.surface)
                        .foregroundStyle(Brand.ink)
                        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Brand.hairline, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(controller.isBusy)

                Button {
                    controller.dismissFailedSync()
                } label: {
                    Text("Dismiss")
                        .font(.system(size: 11, weight: .medium))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 4)
                        .foregroundStyle(Brand.muted)
                }
                .buttonStyle(.plain)
                .disabled(controller.isBusy)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(Brand.warning.opacity(0.08))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Brand.warning.opacity(0.28), lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private var offlineSection: some View {
        HubStartupCard(
            phase: controller.hubBootPhase,
            onStart: { controller.probeAndStartIfNeeded(userInitiated: true) },
            onCancel: { controller.cancelHubStartup() }
        )
    }

    private var footerSection: some View {
        HStack(spacing: 8) {
            Button {
                controller.openConsole()
            } label: {
                Text("Open Edith Console")
                    .font(.system(size: 12, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 7)
                    .background(Brand.accent)
                    .foregroundStyle(Brand.accentInk)
                    .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .buttonStyle(.plain)

            if controller.overview?.daemon.companionLinked == true {
                Button {
                    controller.unlinkMac()
                } label: {
                    Image(systemName: "link.badge.plus")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(Brand.muted)
                        .frame(width: 30, height: 30)
                        .background(Brand.surface)
                        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Brand.hairline, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .help("Unlink companion session")
            }

            Button {
                controller.shutdownForQuit()
            } label: {
                Image(systemName: "power")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(Brand.muted)
                    .frame(width: 30, height: 30)
                    .background(Brand.surface)
                    .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Brand.hairline, lineWidth: 1))
            }
            .buttonStyle(.plain)
            .help("Quit Edith")
        }
    }

    private func agentSubtitle(_ agent: LocalAgentEntry) -> String {
        if !agent.connected {
            return "Detected on Mac"
        }
        if agent.connectionMode != "hub" {
            return "Direct config · click Switch to Hub"
        }
        let modeLabel = agent.accessMode == "read" ? "Read only" : "Read & write"
        return "\(modeLabel) · \(sphereSummary(agent.spheres))"
    }

    private func sphereSummary(_ spheres: [String]) -> String {
        if spheres.isEmpty || spheres.contains("all") {
            return "All spheres"
        }
        return spheres.joined(separator: ", ")
    }
}

private struct LoadedBrandLogo {
    let image: NSImage
    let isMono: Bool
}

@MainActor
private final class BrandLogoStore {
    static let shared = BrandLogoStore()

    private struct ManifestFile: Decodable {
        struct Entry: Decodable {
            let file: String
            let tone: String
            let label: String
        }
        let brands: [String: Entry]
    }

    private var brandsDir: URL?
    private var entries: [String: ManifestFile.Entry] = [:]
    private var cache: [String: LoadedBrandLogo] = [:]

    private static let harnessMap: [String: String] = [
        "antigravity": "antigravity",
        "agy": "antigravity",
        "claude-code": "claude",
        "claude-desktop": "claude",
        "claude": "claude",
        "codex": "codex",
        "cursor": "cursor",
        "vscode": "vscode",
        "vs-code": "vscode",
        "visual-studio-code": "vscode",
        "windsurf": "windsurf",
        "gemini-cli": "gemini",
        "gemini": "gemini",
        "copilot": "githubcopilot",
        "github-copilot": "githubcopilot",
        "githubcopilot": "githubcopilot",
        "opencode": "opencode",
        "openclaw": "openclaw",
        "open-claw": "openclaw",
        "openclaw-gateway": "openclaw",
        "hermes": "hermesagent",
        "hermes-agent": "hermesagent",
        "hermesagent": "hermesagent",
        "amp": "amp",
        "devin": "devin",
        "devin-cli": "devin",
        "grok-bot": "grok-bot",
        "grokbot": "grok-bot",
        "grok": "grok",
        "chatgpt": "openai",
        "openai": "openai",
        "zed": "zed",
        "goose": "goose",
        "cline": "cline",
        "roo-code": "roo",
        "roo": "roo",
        "aider": "aider",
        "kilocode": "kilocode",
        "kilo-code": "kilocode",
        "augment": "augment",
        "augment-code": "augment",
        "qwen": "qwen",
        "qwen-code": "qwen",
        "kiro": "kiro",
        "warp": "warp",
        "junie": "junie",
        "trae": "trae",
        "muse": "muse",
        "instinct": "instinct",
    ]

    private init() {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser
        var candidates: [URL] = []
        if let res = Bundle.main.resourceURL {
            candidates.append(res.appendingPathComponent("brands"))
        }
        candidates.append(home.appendingPathComponent(".local/share/engram/brands"))
        candidates.append(URL(fileURLWithPath: "/Applications/Edith.app/Contents/Resources/brands"))
        candidates.append(URL(fileURLWithPath: "/Applications/Engram.app/Contents/Resources/brands"))
        candidates.append(home.appendingPathComponent(".local/share/engram/dist/Edith.app/Contents/Resources/brands"))
        candidates.append(home.appendingPathComponent(".local/share/engram/dist/Engram.app/Contents/Resources/brands"))

        for dir in candidates {
            let manifestURL = dir.appendingPathComponent("manifest.json")
            if let data = try? Data(contentsOf: manifestURL),
               let parsed = try? JSONDecoder().decode(ManifestFile.self, from: data),
               !parsed.brands.isEmpty {
                self.brandsDir = dir
                self.entries = parsed.brands
                break
            }
        }
    }

    private func resolveBrandId(harness: String?, label: String?) -> String? {
        let rawCandidates = [harness, label].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
        for raw in rawCandidates {
            if let mapped = Self.harnessMap[raw] { return mapped }
            if entries[raw] != nil { return raw }
            let slug = raw
                .replacingOccurrences(of: "_", with: "-")
                .replacingOccurrences(of: " ", with: "-")
            if let mapped = Self.harnessMap[slug] { return mapped }
            if entries[slug] != nil { return slug }
            // Check canonical prefix words (e.g. "claude code (work)" -> "claude", "codex cli" -> "codex")
            if slug.hasPrefix("grok-bot") || slug.hasPrefix("grokbot") { return "grok-bot" }
            if slug.hasPrefix("grok") { return "grok" }
            if slug.hasPrefix("claude") { return "claude" }
            if slug.hasPrefix("codex") { return "codex" }
            if slug.hasPrefix("antigravity") { return "antigravity" }
            if slug.hasPrefix("cursor") { return "cursor" }
            if slug.hasPrefix("chatgpt") || slug.hasPrefix("openai") { return "openai" }
            if slug.hasPrefix("gemini") { return "gemini" }
            if slug.hasPrefix("windsurf") { return "windsurf" }
            if slug.hasPrefix("vs-code") || slug.hasPrefix("visual-studio") || slug.hasPrefix("vscode") { return "vscode" }
            if slug.hasPrefix("github-copilot") || slug.hasPrefix("copilot") { return "githubcopilot" }
            if slug.hasPrefix("openclaw") || slug.hasPrefix("open-claw") { return "openclaw" }
            if slug.hasPrefix("hermes") { return "hermesagent" }
            if slug.hasPrefix("opencode") { return "opencode" }
            if slug.hasPrefix("devin") { return "devin" }
            if slug.hasPrefix("aider") { return "aider" }
            if slug.hasPrefix("cline") { return "cline" }
            if slug.hasPrefix("roo") { return "roo" }
            if slug.hasPrefix("goose") { return "goose" }
            if slug.hasPrefix("zed") { return "zed" }
            if slug.hasPrefix("amp") { return "amp" }
        }
        return nil
    }

    func asset(harness: String?, label: String?) -> LoadedBrandLogo? {
        guard let dir = brandsDir, let id = resolveBrandId(harness: harness, label: label) else { return nil }
        if let cached = cache[id] { return cached }
        guard let entry = entries[id] else { return nil }
        let fileURL = dir.appendingPathComponent(entry.file)
        guard let img = NSImage(contentsOf: fileURL) else { return nil }
        let isMono = entry.tone == "mono"
        img.isTemplate = isMono
        let loaded = LoadedBrandLogo(image: img, isMono: isMono)
        cache[id] = loaded
        return loaded
    }

    /// Renders a crisp 120x120 provider badge PNG for UNNotificationAttachment.
    func notificationAttachment(harness: String?, label: String?, uniqueId: String) -> UNNotificationAttachment? {
        guard let loaded = asset(harness: harness, label: label) else { return nil }
        let pxSize = 120
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: pxSize,
            pixelsHigh: pxSize,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else {
            return nil
        }
        rep.size = NSSize(width: pxSize, height: pxSize)
        guard let ctx = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = ctx
        defer { NSGraphicsContext.restoreGraphicsState() }

        let canvas = NSRect(x: 0, y: 0, width: pxSize, height: pxSize)
        NSColor.clear.setFill()
        canvas.fill()

        let isDarkMode = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let badgeRect = canvas.insetBy(dx: 4, dy: 4)
        let badgePath = NSBezierPath(roundedRect: badgeRect, xRadius: 28, yRadius: 28)
        if isDarkMode {
            NSColor(calibratedRed: 0.075, green: 0.090, blue: 0.086, alpha: 1.0).setFill()
            badgePath.fill()
            NSColor(calibratedRed: 0.161, green: 0.196, blue: 0.184, alpha: 1.0).setStroke()
        } else {
            NSColor(calibratedRed: 0.961, green: 0.969, blue: 0.965, alpha: 1.0).setFill()
            badgePath.fill()
            NSColor(calibratedRed: 0.839, green: 0.875, blue: 0.859, alpha: 1.0).setStroke()
        }
        badgePath.lineWidth = 2.0
        badgePath.stroke()

        let srcSize = loaded.image.size
        let maxGlyph: CGFloat = 68
        let ratio = (srcSize.width > 0 && srcSize.height > 0)
            ? min(maxGlyph / srcSize.width, maxGlyph / srcSize.height)
            : 1.0
        let drawW = max(1, srcSize.width * ratio)
        let drawH = max(1, srcSize.height * ratio)
        let glyphRect = NSRect(
            x: (CGFloat(pxSize) - drawW) / 2.0,
            y: (CGFloat(pxSize) - drawH) / 2.0,
            width: drawW,
            height: drawH
        )

        if loaded.isMono, let tinted = loaded.image.copy() as? NSImage {
            tinted.isTemplate = false
            tinted.lockFocus()
            (isDarkMode ? NSColor.white : NSColor(calibratedRed: 0.067, green: 0.086, blue: 0.082, alpha: 1.0)).set()
            NSRect(origin: .zero, size: tinted.size).fill(using: .sourceAtop)
            tinted.unlockFocus()
            tinted.draw(in: glyphRect, from: .zero, operation: .sourceOver, fraction: 1.0)
        } else {
            loaded.image.draw(in: glyphRect, from: .zero, operation: .sourceOver, fraction: 1.0)
        }

        guard let pngData = rep.representation(using: .png, properties: [:]) else { return nil }
        let safeId = uniqueId.replacingOccurrences(of: #"[^A-Za-z0-9_-]+"#, with: "-", options: .regularExpression)
        let tmpURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("engram-notif-\(safeId)-\(UUID().uuidString).png")
        do {
            try pngData.write(to: tmpURL, options: .atomic)
            return try UNNotificationAttachment(
                identifier: "provider-\(safeId)",
                url: tmpURL,
                options: [UNNotificationAttachmentOptionsTypeHintKey: UTType.png.identifier]
            )
        } catch {
            try? FileManager.default.removeItem(at: tmpURL)
            return nil
        }
    }
}

struct LivePulseDot: View {
    var color: Color = Brand.accent
    var size: CGFloat = 6
    var active: Bool = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pulsing = false

    var body: some View {
        ZStack {
            if active && !reduceMotion {
                Circle()
                    .stroke(color.opacity(0.75), lineWidth: 1)
                    .frame(width: size, height: size)
                    .scaleEffect(pulsing ? 2.25 : 0.9)
                    .opacity(pulsing ? 0.0 : 0.82)
                    .animation(
                        .easeOut(duration: 1.85).repeatForever(autoreverses: false),
                        value: pulsing
                    )
            }
            Circle()
                .fill(color)
                .frame(width: size, height: size)
        }
        .frame(width: size + 4, height: size + 4)
        .onAppear {
            if active && !reduceMotion {
                pulsing = true
            }
        }
        .onDisappear {
            pulsing = false
        }
    }
}

private struct LiveWaveformBars: View {
    var color: Color = Brand.accent
    var height: CGFloat = 8.5
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var animating = false

    var body: some View {
        HStack(alignment: .bottom, spacing: 1.5) {
            bar(minScale: 0.32, maxScale: 0.96, restScale: 0.45, duration: 0.68, delay: 0.0)
            bar(minScale: 0.46, maxScale: 1.00, restScale: 0.82, duration: 0.54, delay: 0.16)
            bar(minScale: 0.28, maxScale: 0.88, restScale: 0.58, duration: 0.76, delay: 0.31)
        }
        .frame(height: height)
        .onAppear {
            if !reduceMotion {
                animating = true
            }
        }
        .onDisappear {
            animating = false
        }
    }

    private func bar(minScale: CGFloat, maxScale: CGFloat, restScale: CGFloat, duration: Double, delay: Double) -> some View {
        Capsule(style: .continuous)
            .fill(color)
            .frame(width: 2, height: height)
            .scaleEffect(y: reduceMotion ? restScale : (animating ? maxScale : minScale), anchor: .bottom)
            .animation(
                reduceMotion
                    ? nil
                    : .easeInOut(duration: duration).repeatForever(autoreverses: true).delay(delay),
                value: animating
            )
    }
}

private struct LiveSignalBadge: View {
    var text: String = "Live"
    var color: Color = Brand.accent

    var body: some View {
        HStack(spacing: 4) {
            LiveWaveformBars(color: color, height: 8)
            Text(text)
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(color)
                .lineLimit(1)
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(color.opacity(0.11))
        .overlay(
            Capsule()
                .strokeBorder(color.opacity(0.32), lineWidth: 1)
        )
        .clipShape(Capsule())
        .fixedSize()
    }
}

private struct ProviderLogoMark: View {
    let harness: String?
    let label: String?
    var size: CGFloat = 24
    var isLive: Bool = false
    var isMuted: Bool = false
    var fallbackSymbol: String = "cpu"
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pulseActive = false

    var body: some View {
        let asset = BrandLogoStore.shared.asset(harness: harness, label: label)
        let cornerRadius = max(4.5, size * 0.28)
        let iconSize = size * 0.64
        let dotSize = max(6.5, size * 0.29)

        ZStack {
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .fill(Brand.raised)
                .overlay(
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .strokeBorder(
                            isLive ? Brand.accent.opacity(0.55) : Brand.hairline,
                            lineWidth: 1
                        )
                )
                .shadow(color: isLive ? Brand.accent.opacity(0.14) : .clear, radius: isLive ? 4 : 0)

            if let asset {
                Image(nsImage: asset.image)
                    .resizable()
                    .renderingMode(asset.isMono ? .template : .original)
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fit)
                    .frame(width: iconSize, height: iconSize)
                    .foregroundStyle(isMuted ? Brand.muted : Brand.ink)
                    .opacity(isMuted && !asset.isMono ? 0.68 : 1.0)
            } else {
                Image(systemName: fallbackSymbol)
                    .font(.system(size: max(9, size * 0.44), weight: .medium))
                    .foregroundStyle(isLive ? Brand.accent : (isMuted ? Brand.muted : Brand.ink))
            }
        }
        .frame(width: size, height: size)
        .overlay(alignment: .bottomTrailing) {
            if isLive {
                ZStack {
                    if !reduceMotion {
                        Circle()
                            .fill(Brand.accent)
                            .frame(width: dotSize, height: dotSize)
                            .scaleEffect(pulseActive ? 2.3 : 1.0)
                            .opacity(pulseActive ? 0.0 : 0.6)
                            .animation(
                                .easeOut(duration: 1.85).repeatForever(autoreverses: false),
                                value: pulseActive
                            )
                    }
                    Circle()
                        .fill(Brand.accent)
                        .frame(width: dotSize, height: dotSize)
                        .overlay(
                            Circle()
                                .strokeBorder(Brand.surface, lineWidth: 1.5)
                        )
                }
                .offset(x: 2.5, y: 2.5)
                .onAppear {
                    if !reduceMotion {
                        pulseActive = true
                    }
                }
                .onDisappear {
                    pulseActive = false
                }
            }
        }
    }
}

private struct ActiveSessionCard: View {
    let session: ActiveSessionEntry
    let steerOpen: Bool
    @Binding var noteText: String
    let saveRule: Bool
    let isBusy: Bool
    var siblingCount: Int = 0
    var isGroupExpanded: Bool = false
    var onToggleGroup: () -> Void = {}
    var onDismiss: () -> Void = {}
    let onFocus: () -> Void
    let onToggleSteer: () -> Void
    let onToggleSaveRule: () -> Void
    let onSendSteer: () -> Void
    @State private var hovered = false

    private var stateBadge: some View {
        switch session.effectiveState {
        case "blocked":
            return AnyView(LiveSignalBadge(text: "Needs input", color: Brand.warning))
        case "waiting":
            return AnyView(
                HStack(spacing: 4) {
                    Circle()
                        .fill(Brand.warning)
                        .frame(width: 5, height: 5)
                    Text("Waiting for you")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(Brand.warning)
                        .lineLimit(1)
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(Brand.warning.opacity(0.11))
                .overlay(
                    Capsule()
                        .strokeBorder(Brand.warning.opacity(0.32), lineWidth: 1)
                )
                .clipShape(Capsule())
                .fixedSize()
            )
        default:
            return AnyView(LiveSignalBadge(text: "Working", color: Brand.accent))
        }
    }

    private var metaLine: String {
        var parts: [String] = [session.repoName]
        if let host = session.hostAppLabel, !host.isEmpty {
            parts.append(host)
        }
        if let subCount = session.subagentCount, subCount > 0 {
            parts.append("\(subCount) subagent\(subCount == 1 ? "" : "s")")
        }
        if session.effectiveState == "working",
           let lastTool = session.recentTools.last,
           !lastTool.isEmpty {
            parts.append(lastTool)
        }
        return parts.joined(separator: " · ")
    }

    private var borderStrokeColor: Color {
        if hovered || steerOpen {
            return (session.effectiveState == "working" ? Brand.accent : Brand.warning).opacity(0.5)
        }
        switch session.effectiveState {
        case "blocked": return Brand.warning.opacity(0.45)
        case "waiting": return Brand.warning.opacity(0.32)
        default: return Brand.hairline
        }
    }

    var body: some View {
        let isWorking = session.effectiveState == "working"
        let isAttentionState = session.effectiveState == "waiting" || session.effectiveState == "blocked"
        let focusTarget = session.hostAppLabel ?? session.label

        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Button(action: onFocus) {
                    HStack(spacing: 8) {
                        ProviderLogoMark(
                            harness: session.runtime,
                            label: session.label,
                            size: 26,
                            isLive: isWorking,
                            fallbackSymbol: "terminal"
                        )
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 5) {
                                Text(session.label)
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .foregroundStyle(Brand.ink)
                                    .lineLimit(1)
                                stateBadge
                            }
                            Text(metaLine)
                                .font(.system(size: 10, weight: .medium, design: .monospaced))
                                .foregroundStyle(Brand.muted)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Open in \(focusTarget) (\(session.repoName))")

                Button(action: onToggleSteer) {
                    HStack(spacing: 3) {
                        Image(systemName: "paperplane")
                            .font(.system(size: 9))
                        Text(steerOpen ? "Close" : "Steer")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .foregroundStyle(steerOpen ? Brand.accent : Brand.ink)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Brand.raised)
                    .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(steerOpen ? Brand.accent.opacity(0.45) : Brand.hairline, lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                }
                .buttonStyle(.plain)

                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Brand.muted)
                        .frame(width: 20, height: 20)
                        .background(Brand.raised.opacity(hovered ? 1 : 0.45))
                        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                }
                .buttonStyle(.plain)
                .help("Dismiss session")
            }

            if siblingCount > 0 {
                Button(action: onToggleGroup) {
                    HStack(spacing: 4) {
                        Image(systemName: isGroupExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 8.5, weight: .semibold))
                        Text(isGroupExpanded ? "Hide \(siblingCount)" : "+\(siblingCount) more in \(session.repoName)")
                            .font(.system(size: 9.5, weight: .semibold))
                    }
                    .foregroundStyle(Brand.muted)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(Brand.raised)
                    .overlay(Capsule().strokeBorder(Brand.hairline, lineWidth: 1))
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }

            if isAttentionState, let summary = session.lastSummary, !summary.isEmpty {
                Button(action: onFocus) {
                    HStack(alignment: .top, spacing: 6) {
                        Text(MarkdownFormatter.stripSyntax(summary))
                            .font(.system(size: 10.5))
                            .foregroundStyle(Brand.ink.opacity(0.9))
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if let host = session.hostAppLabel, !host.isEmpty {
                            Text("Open in \(host) →")
                                .font(.system(size: 9.5, weight: .semibold))
                                .foregroundStyle(Brand.warning)
                                .fixedSize()
                        }
                    }
                    .padding(.horizontal, 7)
                    .padding(.vertical, 5)
                    .background(Brand.canvas.opacity(0.65))
                    .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Brand.warning.opacity(0.22), lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                }
                .buttonStyle(.plain)
                .help("Open in \(focusTarget)")
            }

            if steerOpen {
                HStack(spacing: 5) {
                    TextField(
                        "Steer \(session.label) (e.g. run tests first)…",
                        text: $noteText
                    )
                    .textFieldStyle(.plain)
                    .font(.system(size: 11))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(Brand.canvas)
                    .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Brand.hairline, lineWidth: 1))
                    .onSubmit(onSendSteer)

                    Button("Send", action: onSendSteer)
                        .buttonStyle(.plain)
                        .font(.system(size: 10, weight: .semibold))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(Brand.accent)
                        .foregroundStyle(Brand.accentInk)
                        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                        .disabled(noteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isBusy)
                }

                Button(action: onToggleSaveRule) {
                    HStack(spacing: 4) {
                        Image(systemName: saveRule ? "checkmark.square.fill" : "square")
                            .font(.system(size: 10))
                            .foregroundStyle(saveRule ? Brand.accent : Brand.muted)
                        Text("Also save as \(session.repoName) convention in memory")
                            .font(.system(size: 10))
                            .foregroundStyle(Brand.muted)
                    }
                }
                .buttonStyle(.plain)
            }
        }
        .padding(8)
        .background(hovered ? Brand.raised : Brand.surface)
        .overlay(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .strokeBorder(borderStrokeColor, lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        .onHover { hovered = $0 }
    }
}

private enum MarkdownFormatter {
    static func attributed(_ raw: String, codeColor: Color = Brand.accent) -> AttributedString {
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { line -> String in
                var s = String(line).trimmingCharacters(in: .whitespaces)
                if let range = s.range(of: #"^#{1,6}\s+"#, options: .regularExpression) {
                    let rest = String(s[range.upperBound...]).trimmingCharacters(in: .whitespaces)
                    s = rest.isEmpty ? "" : "**\(rest)**"
                } else if let range = s.range(of: #"^[-*•]\s+"#, options: .regularExpression) {
                    s = "• " + String(s[range.upperBound...])
                }
                return balanceInlineTokens(s)
            }
            .joined(separator: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        let options = AttributedString.MarkdownParsingOptions(
            allowsExtendedAttributes: false,
            interpretedSyntax: .inlineOnlyPreservingWhitespace,
            failurePolicy: .returnPartiallyParsedIfPossible
        )
        if var parsed = try? AttributedString(markdown: normalized, options: options) {
            for run in parsed.runs {
                if run.inlinePresentationIntent?.contains(.code) == true {
                    parsed[run.range].foregroundColor = codeColor
                    parsed[run.range].backgroundColor = Brand.canvas.opacity(0.85)
                }
            }
            return parsed
        }
        return AttributedString(stripSyntax(raw))
    }

    private static func balanceInlineTokens(_ line: String) -> String {
        var out = line
        if out.filter({ $0 == "`" }).count % 2 == 1, let last = out.lastIndex(of: "`") {
            out.remove(at: last)
        }
        if countOccurrences(of: "**", in: out) % 2 == 1 {
            if out.hasSuffix("...") {
                out = String(out.dropLast(3)) + "**..."
            } else if out.hasSuffix("…") {
                out = String(out.dropLast(1)) + "**…"
            } else if let range = out.range(of: "**", options: .backwards) {
                out.removeSubrange(range)
            }
        }
        return out
    }

    private static func countOccurrences(of needle: String, in haystack: String) -> Int {
        var count = 0
        var searchRange = haystack.startIndex..<haystack.endIndex
        while let found = haystack.range(of: needle, range: searchRange) {
            count += 1
            searchRange = found.upperBound..<haystack.endIndex
        }
        return count
    }

    static func stripSyntax(_ raw: String) -> String {
        stripInlineMarkdown(
            raw
                .replacingOccurrences(of: "\r\n", with: "\n")
                .replacingOccurrences(of: #"(?m)^```.*$"#, with: "", options: .regularExpression)
                .replacingOccurrences(of: #"(?m)^#{1,6}\s+"#, with: "", options: .regularExpression)
                .replacingOccurrences(of: #"(?m)^>\s?"#, with: "", options: .regularExpression)
                .replacingOccurrences(of: #"(?m)^[-*_]{3,}\s*$"#, with: "", options: .regularExpression)
        )
    }

    static func notificationBody(_ raw: String, options: [String] = [], maxChars: Int = 200) -> String {
        let lines = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: false)
        var blocks: [(isHeading: Bool, text: String)] = []
        for rawLine in lines {
            let trimmed = String(rawLine).trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty { continue }
            if trimmed.hasPrefix("```") { continue }
            if trimmed.range(of: #"^[-*_]{3,}$"#, options: .regularExpression) != nil { continue }

            var isHeading = false
            var line = trimmed
            if let range = line.range(of: #"^#{1,6}\s+"#, options: .regularExpression) {
                isHeading = true
                line = String(line[range.upperBound...]).trimmingCharacters(in: .whitespaces)
            } else if let range = line.range(of: #"^>\s*"#, options: .regularExpression) {
                line = String(line[range.upperBound...]).trimmingCharacters(in: .whitespaces)
            }

            if !isHeading, let range = line.range(of: #"^[-*+]\s+"#, options: .regularExpression) {
                line = "• " + String(line[range.upperBound...])
            }

            let cleaned = collapseInlineWhitespace(stripInlineMarkdown(line))
            if cleaned.isEmpty { continue }

            if let last = blocks.last, last.isHeading, !isHeading {
                blocks.removeLast()
                let endsWithPunctuation = last.text.last.map { ":?!.—…".contains($0) } ?? false
                let joined = endsWithPunctuation ? "\(last.text) \(cleaned)" : "\(last.text): \(cleaned)"
                blocks.append((false, joined))
            } else {
                blocks.append((isHeading, cleaned))
            }
        }

        var body = blocks.prefix(3).map(\.text).joined(separator: "\n")
        let cleanOptions = options
            .map { collapseInlineWhitespace(stripSyntax($0)) }
            .filter { !$0.isEmpty }
        if !cleanOptions.isEmpty {
            let optionLine = "Options: " + cleanOptions.prefix(3).joined(separator: " · ")
            if body.isEmpty {
                body = optionLine
            } else if body.count + optionLine.count + 1 <= maxChars {
                body = "\(body)\n\(optionLine)"
            }
        }
        return truncateAtWordBoundary(body, maxChars: maxChars)
    }

    static func notificationCommandBody(command: String?, summary: String, reason: String?, maxChars: Int = 200) -> String {
        let cleanCmd = command.map { collapseInlineWhitespace($0) } ?? ""
        if !cleanCmd.isEmpty {
            var out = "$ \(cleanCmd)"
            let cleanReason = reason.map { notificationBody($0, maxChars: 110) } ?? ""
            if !cleanReason.isEmpty,
               cleanReason.caseInsensitiveCompare(cleanCmd) != .orderedSame,
               out.count + cleanReason.count + 1 <= maxChars {
                out = "\(out)\n\(cleanReason)"
            }
            return truncateAtWordBoundary(out, maxChars: maxChars)
        }
        return notificationBody(summary, maxChars: maxChars)
    }

    private static func stripInlineMarkdown(_ line: String) -> String {
        var out = line
        out = out.replacingOccurrences(of: #"!\[([^\]]*)\]\([^)]+\)"#, with: "$1", options: .regularExpression)
        out = out.replacingOccurrences(of: #"\[([^\]]+)\]\([^)]+\)"#, with: "$1", options: .regularExpression)
        out = out.replacingOccurrences(of: "~~([^~]+)~~", with: "$1", options: .regularExpression)
        out = out.replacingOccurrences(of: "`([^`]+)`", with: "$1", options: .regularExpression)
        out = out.replacingOccurrences(of: "**", with: "")
        out = out.replacingOccurrences(of: "__", with: "")
        out = out.replacingOccurrences(of: "`", with: "")
        out = out.replacingOccurrences(of: #"(^|[\s(])\*([^*\n]+)\*([\s.,;:!?)]|$)"#, with: "$1$2$3", options: .regularExpression)
        out = out.replacingOccurrences(of: #"(^|[\s(])_([^_\n]+)_([\s.,;:!?)]|$)"#, with: "$1$2$3", options: .regularExpression)
        return out
    }

    private static func collapseInlineWhitespace(_ text: String) -> String {
        text
            .replacingOccurrences(of: #"[ \t\n]+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func truncateAtWordBoundary(_ text: String, maxChars: Int) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count > maxChars, maxChars > 1 else { return trimmed }
        let limitIdx = trimmed.index(trimmed.startIndex, offsetBy: maxChars - 1)
        let prefix = String(trimmed[..<limitIdx])
        if let lastSpace = prefix.lastIndex(where: { $0 == " " || $0 == "\n" }),
           prefix.distance(from: lastSpace, to: prefix.endIndex) <= 32 {
            let sliced = String(prefix[..<lastSpace]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !sliced.isEmpty {
                return "\(sliced)…"
            }
        }
        return "\(prefix.trimmingCharacters(in: .whitespacesAndNewlines))…"
    }
}

private struct QuietActionButton: View {
    let title: String
    var systemImage: String? = nil
    var active: Bool = false
    let action: () -> Void
    @State private var hovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                if let icon = systemImage {
                    Image(systemName: icon)
                        .font(.system(size: 9.5, weight: .medium))
                }
                Text(title)
                    .font(.system(size: 11, weight: .medium))
            }
            .foregroundStyle(active ? Brand.accent : (hovered ? Brand.ink : Brand.muted))
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(active ? Brand.accent.opacity(0.11) : (hovered ? Brand.raised : Color.clear))
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
    }
}

private struct NativeOptionRowButton: View {
    let option: NativeOptionEntry
    let index: Int
    let action: () -> Void
    @State private var hovered = false

    private var tone: String { option.tone ?? "secondary" }

    var body: some View {
        Button(action: action) {
            HStack(alignment: .center, spacing: 8) {
                Text("\(index + 1)")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(
                        tone == "primary"
                            ? Brand.accentInk.opacity(0.75)
                            : tone == "danger"
                                ? Brand.danger.opacity(0.8)
                                : Brand.muted
                    )
                    .frame(width: 14, alignment: .leading)

                VStack(alignment: .leading, spacing: 1.5) {
                    Text(option.label)
                        .font(.system(size: 11.5, weight: tone == "primary" ? .semibold : .medium))
                        .foregroundStyle(
                            tone == "primary"
                                ? Brand.accentInk
                                : tone == "danger"
                                    ? Brand.danger
                                    : Brand.ink
                        )
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                        .multilineTextAlignment(.leading)

                    if let desc = option.description, !desc.isEmpty, tone == "secondary" {
                        Text(desc)
                            .font(.system(size: 10))
                            .foregroundStyle(Brand.muted)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                            .multilineTextAlignment(.leading)
                    }
                }

                Spacer(minLength: 4)

                if let desc = option.description, !desc.isEmpty, tone == "primary" {
                    Text(desc)
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(Brand.accentInk.opacity(0.78))
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6.5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(backgroundFill)
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .strokeBorder(borderColor, lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
    }

    private var backgroundFill: Color {
        switch tone {
        case "primary":
            return hovered ? Brand.accent.opacity(0.88) : Brand.accent
        case "danger":
            return hovered ? Brand.danger.opacity(0.18) : Brand.danger.opacity(0.10)
        default:
            return hovered ? Brand.surface : Brand.raised
        }
    }

    private var borderColor: Color {
        switch tone {
        case "primary":
            return Brand.accent
        case "danger":
            return hovered ? Brand.danger.opacity(0.55) : Brand.danger.opacity(0.32)
        default:
            return hovered ? Brand.accent.opacity(0.42) : Brand.hairline
        }
    }
}

private struct RemoteAlertCard: View {
    let item: ApprovalEntry
    let steerOpen: Bool
    @Binding var steerNote: String
    let saveRule: Bool
    let isBusy: Bool
    let onGoToAgent: () -> Void
    let onFocusOnly: () -> Void
    let onOpenDetails: () -> Void
    let onToggleSteer: () -> Void
    let onSelectOption: (String) -> Void
    let onSelectNativeOption: (NativeOptionEntry) -> Void
    let onToggleSaveRule: () -> Void
    let onResolve: (String) -> Void
    @State private var dismissHover = false

    private var hasSteer: Bool {
        !steerNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var accentColor: Color {
        item.isQuestion ? Brand.accent : Brand.warning
    }

    private var subtitleMeta: String {
        var parts: [String] = []
        if let proj = item.project, !proj.isEmpty {
            parts.append(proj)
        }
        if let host = item.hostAppLabel, !host.isEmpty {
            parts.append(host)
        }
        if let br = item.effectiveBranch, !br.isEmpty {
            parts.append(br)
        } else if !item.isQuestion, let tool = item.tool, !tool.isEmpty {
            parts.append(tool)
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Header: Provider logo + Agent identity + quiet top-right dismiss/focus
            HStack(alignment: .center, spacing: 9) {
                ProviderLogoMark(
                    harness: item.harness,
                    label: item.agentLabel,
                    size: 26,
                    isLive: true,
                    fallbackSymbol: item.isQuestion ? "bubble.left.and.text.bubble.right" : "terminal"
                )

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(item.agentLabel ?? item.harness ?? "Agent")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(Brand.ink)
                            .lineLimit(1)
                        LiveSignalBadge(
                            text: item.isQuestion ? "Waiting" : "Approval",
                            color: accentColor
                        )
                    }
                    if !subtitleMeta.isEmpty {
                        Text(subtitleMeta)
                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                            .foregroundStyle(Brand.muted)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }

                Spacer(minLength: 4)

                HStack(spacing: 4) {
                    if let age = item.relativeAge {
                        Text(age)
                            .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(Brand.muted.opacity(0.85))
                    }
                    if item.isQuestion {
                        Button {
                            onResolve("dismiss")
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(dismissHover ? Brand.ink : Brand.muted)
                                .frame(width: 22, height: 22)
                                .background(dismissHover ? Brand.raised : Color.clear)
                                .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .onHover { dismissHover = $0 }
                        .help("Dismiss alert")
                    } else if item.isPermission {
                        Button(action: onFocusOnly) {
                            Image(systemName: "arrow.up.forward.app")
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(dismissHover ? Brand.ink : Brand.muted)
                                .frame(width: 22, height: 22)
                                .background(dismissHover ? Brand.raised : Color.clear)
                                .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .onHover { dismissHover = $0 }
                        .help("Jump to \(item.agentLabel ?? "agent") terminal tab or window")
                    }
                }
            }

            // Body: Editorial Markdown prose for questions; crisp code well for shell permissions
            if item.isQuestion {
                HStack(alignment: .top, spacing: 9) {
                    Capsule(style: .continuous)
                        .fill(Brand.accent.opacity(0.62))
                        .frame(width: 2)
                        .padding(.vertical, 2)

                    VStack(alignment: .leading, spacing: 6) {
                        Text(MarkdownFormatter.attributed(item.subtitle))
                            .font(.system(size: 12))
                            .foregroundStyle(Brand.ink)
                            .lineSpacing(2.5)
                            .lineLimit(5)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        if !item.displayNativeOptions.isEmpty {
                            VStack(spacing: 5) {
                                ForEach(Array(item.displayNativeOptions.prefix(6).enumerated()), id: \.element.id) { idx, opt in
                                    NativeOptionRowButton(option: opt, index: idx) {
                                        if opt.interactive {
                                            onSelectNativeOption(opt)
                                        } else {
                                            onSelectOption(opt.label)
                                        }
                                    }
                                }
                            }
                            .disabled(isBusy)
                        }

                        if let note = item.cleanedContextNote, !note.isEmpty {
                            Text(MarkdownFormatter.attributed(note, codeColor: Brand.muted))
                                .font(.system(size: 10.5))
                                .foregroundStyle(Brand.muted)
                                .lineSpacing(1.8)
                                .lineLimit(2)
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        if !item.effectiveRecentTools.isEmpty {
                            HStack(spacing: 4) {
                                Image(systemName: "wrench.and.screwdriver")
                                    .font(.system(size: 8.5))
                                Text("Recent: \(item.effectiveRecentTools.prefix(3).joined(separator: ", "))")
                                    .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                            }
                            .foregroundStyle(Brand.muted.opacity(0.8))
                        }
                    }
                }
            } else {
                Text(item.command ?? item.subtitle)
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .foregroundStyle(Brand.ink)
                    .lineSpacing(2)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(9)
                    .background(Brand.canvas)
                    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(Brand.hairline, lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            }

            if steerOpen {
                VStack(alignment: .leading, spacing: 6) {
                    TextField(
                        item.isQuestion ? "Queue a reply or steering note for next step…" : "Tell agent what to do instead…",
                        text: $steerNote
                    )
                    .textFieldStyle(.plain)
                    .font(.system(size: 11.5))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 6)
                    .background(Brand.canvas)
                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Brand.accent.opacity(0.45), lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .onSubmit {
                        onResolve(item.isQuestion ? "steer" : "deny")
                    }

                    Button(action: onToggleSaveRule) {
                        HStack(spacing: 5) {
                            Image(systemName: saveRule ? "checkmark.square.fill" : "square")
                                .font(.system(size: 10))
                                .foregroundStyle(saveRule ? Brand.accent : Brand.muted)
                            Text("Save steering instruction to project memory")
                                .font(.system(size: 10))
                                .foregroundStyle(Brand.muted)
                        }
                    }
                    .buttonStyle(.plain)
                }
            }

            // Footer: Exact native options stack for permissions, single primary action for questions
            Group {
                if item.isQuestion {
                    HStack(spacing: 6) {
                        if hasSteer {
                            Button {
                                onResolve("steer")
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: "paperplane.fill")
                                        .font(.system(size: 9.5))
                                    Text("Send steer")
                                }
                                .font(.system(size: 11.5, weight: .semibold))
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(Brand.accent)
                                .foregroundStyle(Brand.accentInk)
                                .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            }
                            .buttonStyle(.plain)
                        } else {
                            Button(action: onGoToAgent) {
                                HStack(spacing: 5) {
                                    Image(systemName: "arrow.up.forward.app")
                                        .font(.system(size: 10, weight: .semibold))
                                    Text("Go to \(item.hostAppLabel ?? item.agentLabel ?? "Agent")")
                                }
                                .font(.system(size: 11.5, weight: .semibold))
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(Brand.accent)
                                .foregroundStyle(Brand.accentInk)
                                .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .help("Jump straight to this agent’s tab and resolve this alert")
                        }

                        Spacer(minLength: 4)

                        QuietActionButton(
                            title: steerOpen ? "Hide" : "Steer",
                            systemImage: "arrow.triangle.turn.up.right.diamond",
                            active: steerOpen,
                            action: onToggleSteer
                        )
                        QuietActionButton(
                            title: "Details",
                            action: onOpenDetails
                        )
                        .help("Open full question details in Edith web app")
                    }
                } else if item.isPermission && !hasSteer {
                    VStack(spacing: 6) {
                        VStack(spacing: 5) {
                            ForEach(Array(item.displayNativeOptions.prefix(6).enumerated()), id: \.element.id) { idx, opt in
                                NativeOptionRowButton(option: opt, index: idx) {
                                    onSelectNativeOption(opt)
                                }
                            }
                        }

                        HStack(spacing: 6) {
                            Button(action: onFocusOnly) {
                                HStack(spacing: 4) {
                                    Image(systemName: "arrow.up.forward.app")
                                        .font(.system(size: 9.5))
                                    Text("Jump to \(item.hostAppLabel ?? "Agent")")
                                }
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(Brand.muted)
                            }
                            .buttonStyle(.plain)
                            Spacer(minLength: 4)
                            QuietActionButton(
                                title: steerOpen ? "Hide" : "Steer",
                                systemImage: "arrow.triangle.turn.up.right.diamond",
                                active: steerOpen,
                                action: onToggleSteer
                            )
                        }
                    }
                } else {
                    HStack(spacing: 6) {
                        Button(hasSteer ? "Approve + Note" : "Approve") {
                            onResolve("approve")
                        }
                        .buttonStyle(.plain)
                        .font(.system(size: 11.5, weight: .semibold))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(Brand.accent)
                        .foregroundStyle(Brand.accentInk)
                        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))

                        Button(item.isPermission ? (hasSteer ? "Steer & Deny" : "Deny") : "Reject") {
                            onResolve(item.isPermission ? "deny" : "reject")
                        }
                        .buttonStyle(.plain)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(Brand.ink)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(Brand.raised)
                        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Brand.hairline, lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))

                        Spacer(minLength: 4)

                        if item.isPermission {
                            QuietActionButton(
                                title: steerOpen ? "Hide" : "Steer",
                                systemImage: "arrow.triangle.turn.up.right.diamond",
                                active: steerOpen,
                                action: onToggleSteer
                            )
                        }
                    }
                }
            }
            .disabled(isBusy)
        }
        .padding(11)
        .background(Brand.surface)
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(accentColor.opacity(0.28), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}

private struct HostPill: View {
    let title: String
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 10, weight: selected ? .semibold : .medium))
                .foregroundStyle(selected ? Brand.accent : Brand.muted)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(selected ? Brand.accent.opacity(0.12) : Brand.raised)
                .overlay(
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .strokeBorder(selected ? Brand.accent.opacity(0.35) : Brand.hairline, lineWidth: 1)
                )
                .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
        }
        .buttonStyle(.plain)
    }
}

private struct SphereToggleChip: View {
    let label: String
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 9))
                Text(label)
                    .lineLimit(1)
            }
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(selected ? Brand.accent : Brand.muted)
            .padding(.horizontal, 7)
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(selected ? Brand.accent.opacity(0.12) : Brand.surface)
            .overlay(
                RoundedRectangle(cornerRadius: 5, style: .continuous)
                    .strokeBorder(selected ? Brand.accent.opacity(0.35) : Brand.hairline, lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
        }
        .buttonStyle(.plain)
    }
}

private struct QuickLinkButton: View {
    let title: String
    let systemImage: String
    let action: () -> Void
    @State private var hovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                Image(systemName: systemImage)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(Brand.accent)
                Text(title)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Brand.ink)
                Spacer()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(hovered ? Brand.raised : Brand.surface)
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .strokeBorder(hovered ? Brand.accent.opacity(0.35) : Brand.hairline, lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
    }
}

private enum NativeMenuEntry {
    case item(title: String, checked: Bool = false, disabled: Bool = false, action: @MainActor () -> Void)
    case divider
}

@MainActor
private final class MenuClosureBox: NSObject {
    let action: @MainActor () -> Void
    init(_ action: @escaping @MainActor () -> Void) {
        self.action = action
    }
    @objc func invoke(_ sender: Any?) {
        action()
    }
}

private struct MenuAnchorRepresentable: NSViewRepresentable {
    @Binding var viewRef: NSView?

    func makeNSView(context: Context) -> NSView {
        let view = NSView(frame: .zero)
        DispatchQueue.main.async {
            if self.viewRef !== view {
                self.viewRef = view
            }
        }
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        DispatchQueue.main.async {
            if self.viewRef !== nsView {
                self.viewRef = nsView
            }
        }
    }
}

private struct NativeMenuButton<Label: View>: View {
    let entries: () -> [NativeMenuEntry]
    @ViewBuilder let label: () -> Label
    @State private var anchorView: NSView?

    var body: some View {
        Button {
            showMenu()
        } label: {
            label()
        }
        .buttonStyle(.plain)
        .background(MenuAnchorRepresentable(viewRef: $anchorView))
    }

    @MainActor
    private func showMenu() {
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.appearance = NSAppearance(named: .darkAqua)
        var retainedBoxes: [MenuClosureBox] = []

        for entry in entries() {
            switch entry {
            case .divider:
                menu.addItem(.separator())
            case .item(let title, let checked, let disabled, let action):
                let box = MenuClosureBox(action)
                retainedBoxes.append(box)
                let item = NSMenuItem(
                    title: title,
                    action: disabled ? nil : #selector(MenuClosureBox.invoke(_:)),
                    keyEquivalent: ""
                )
                item.target = box
                item.representedObject = box
                item.state = checked ? .on : .off
                item.isEnabled = !disabled
                menu.addItem(item)
            }
        }

        if let view = anchorView, view.window != nil {
            let point = NSPoint(x: 0, y: view.bounds.height + 4)
            withExtendedLifetime(retainedBoxes) {
                _ = menu.popUp(positioning: nil, at: point, in: view)
            }
        } else {
            withExtendedLifetime(retainedBoxes) {
                _ = menu.popUp(positioning: nil, at: NSEvent.mouseLocation, in: nil)
            }
        }
    }
}

private struct HubStartupCard: View {
    let phase: HubBootPhase
    let onStart: () -> Void
    let onCancel: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var ringOneExpanded: Bool = false
    @State private var ringTwoExpanded: Bool = false
    @State private var coreGlow: Bool = false
    @State private var spinnerAngle: Double = 0
    @State private var shimmerShift: CGFloat = -0.5
    @State private var buttonHovered: Bool = false

    private let bootSteps: [String] = [
        "Locate local hub daemon",
        "Bind local socket & Keychain",
        "Load agents & live sessions",
    ]

    private func startAnimationsIfNeeded() {
        guard phase.isActive, !reduceMotion else {
            stopAnimations()
            return
        }
        ringOneExpanded = false
        ringTwoExpanded = false
        coreGlow = false
        spinnerAngle = 0
        shimmerShift = -0.5

        withAnimation(.easeOut(duration: 1.6).repeatForever(autoreverses: false)) {
            ringOneExpanded = true
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.55) {
            guard phase.isActive, !reduceMotion else { return }
            withAnimation(.easeOut(duration: 1.6).repeatForever(autoreverses: false)) {
                ringTwoExpanded = true
            }
        }
        withAnimation(.easeInOut(duration: 1.1).repeatForever(autoreverses: true)) {
            coreGlow = true
        }
        withAnimation(.linear(duration: 0.95).repeatForever(autoreverses: false)) {
            spinnerAngle = 360
        }
        withAnimation(.linear(duration: 1.35).repeatForever(autoreverses: false)) {
            shimmerShift = 1.4
        }
    }

    private func stopAnimations() {
        withAnimation(.easeOut(duration: 0.15)) {
            ringOneExpanded = false
            ringTwoExpanded = false
            coreGlow = false
            spinnerAngle = 0
            shimmerShift = -0.5
        }
    }

    var body: some View {
        VStack(spacing: 14) {
            ZStack {
                if phase.isActive && !reduceMotion {
                    Circle()
                        .stroke(Brand.accent.opacity(ringOneExpanded ? 0.0 : 0.45), lineWidth: 1.4)
                        .frame(width: 44, height: 44)
                        .scaleEffect(ringOneExpanded ? 2.15 : 1.0)
                    Circle()
                        .stroke(Brand.accent.opacity(ringTwoExpanded ? 0.0 : 0.34), lineWidth: 1.2)
                        .frame(width: 44, height: 44)
                        .scaleEffect(ringTwoExpanded ? 2.15 : 1.0)
                }

                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .fill(iconBgColor)
                    .frame(width: 48, height: 48)
                    .overlay(
                        RoundedRectangle(cornerRadius: 13, style: .continuous)
                            .strokeBorder(iconBorderColor, lineWidth: 1)
                    )
                    .shadow(color: phase.isActive ? Brand.accent.opacity(coreGlow ? 0.32 : 0.10) : .clear, radius: 12)
                    .scaleEffect(phase.isActive && coreGlow ? 1.04 : 1.0)

                if isFailed {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 20, weight: .semibold))
                        .foregroundStyle(iconTint)
                } else {
                    EdithMarkShape()
                        .fill(iconTint, style: FillStyle(eoFill: true))
                        .frame(width: 24, height: 24)
                }
            }
            .frame(height: 82)

            VStack(spacing: 5) {
                Text(phase.headline)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(Brand.ink)
                    .multilineTextAlignment(.center)

                if case .failed(let reason) = phase {
                    Text(reason)
                        .font(.system(size: 11.5))
                        .foregroundStyle(Brand.warning)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                } else if phase.isActive {
                    HStack(spacing: 6) {
                        LiveWaveformBars(color: Brand.accent, height: 9)
                        Text("Keeping hooks & remote approvals ready")
                            .font(.system(size: 11))
                            .foregroundStyle(Brand.muted)
                    }
                } else {
                    Text("Starts 2–5ms local hooks, encrypted Keychain sync, and live agent detection on this Mac.")
                        .font(.system(size: 11.5))
                        .foregroundStyle(Brand.muted)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.horizontal, 8)

            if phase.isActive {
                GeometryReader { geo in
                    let fillWidth = max(14, geo.size.width * CGFloat(phase.progress))
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(Brand.canvas)
                            .overlay(Capsule().strokeBorder(Brand.hairline, lineWidth: 1))
                        Capsule()
                            .fill(
                                LinearGradient(
                                    colors: [Brand.accent.opacity(0.75), Brand.accent],
                                    startPoint: .leading,
                                    endPoint: .trailing
                                )
                            )
                            .frame(width: fillWidth)
                            .overlay(
                                GeometryReader { barGeo in
                                    if !reduceMotion {
                                        LinearGradient(
                                            colors: [.clear, Color.white.opacity(0.35), .clear],
                                            startPoint: .leading,
                                            endPoint: .trailing
                                        )
                                        .frame(width: max(28, barGeo.size.width * 0.45))
                                        .offset(x: barGeo.size.width * shimmerShift)
                                    }
                                }
                                .clipped()
                            )
                            .clipShape(Capsule())
                            .animation(.spring(response: 0.42, dampingFraction: 0.85), value: phase.progress)
                    }
                }
                .frame(height: 6)
                .padding(.horizontal, 4)

                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(bootSteps.enumerated()), id: \.offset) { idx, label in
                        let isDone = idx < phase.stepIndex
                        let isCurrent = idx == phase.stepIndex
                        HStack(spacing: 9) {
                            ZStack {
                                if isDone {
                                    Image(systemName: "checkmark.circle.fill")
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(Brand.accent)
                                        .transition(.scale.combined(with: .opacity))
                                } else if isCurrent {
                                    Circle()
                                        .stroke(Brand.accent.opacity(0.22), lineWidth: 1.6)
                                        .frame(width: 12, height: 12)
                                    Circle()
                                        .trim(from: 0, to: 0.34)
                                        .stroke(Brand.accent, style: StrokeStyle(lineWidth: 1.6, lineCap: .round))
                                        .frame(width: 12, height: 12)
                                        .rotationEffect(.degrees(spinnerAngle))
                                } else {
                                    Circle()
                                        .stroke(Brand.hairline, lineWidth: 1.4)
                                        .frame(width: 10, height: 10)
                                }
                            }
                            .frame(width: 14, height: 14)

                            Text(label)
                                .font(.system(size: 11.5, weight: isCurrent ? .medium : .regular))
                                .foregroundStyle(isDone || isCurrent ? Brand.ink : Brand.muted.opacity(0.72))

                            Spacer()

                            if isDone {
                                Text("Done")
                                    .font(.system(size: 10, weight: .medium))
                                    .foregroundStyle(Brand.accent)
                            }
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 10)
                .background(Brand.canvas.opacity(0.65))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Brand.hairline, lineWidth: 1))
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))

                Button(action: onCancel) {
                    Text("Cancel")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(Brand.muted)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 5)
                }
                .buttonStyle(.plain)
            } else {
                Button(action: onStart) {
                    HStack(spacing: 6) {
                        Image(systemName: isFailed ? "arrow.clockwise" : "play.fill")
                            .font(.system(size: 11, weight: .semibold))
                        Text(isFailed ? "Retry Local Hub" : "Start Local Hub")
                            .font(.system(size: 12.5, weight: .semibold))
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 9)
                    .background(buttonHovered ? Brand.accent.opacity(0.92) : Brand.accent)
                    .foregroundStyle(Brand.accentInk)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .scaleEffect(buttonHovered ? 1.008 : 1.0)
                    .animation(.easeOut(duration: 0.14), value: buttonHovered)
                }
                .buttonStyle(.plain)
                .onHover { buttonHovered = $0 }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 18)
        .frame(maxWidth: .infinity)
        .background(Brand.surface)
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(phase.isActive ? Brand.accent.opacity(0.28) : Brand.hairline, lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .onAppear { startAnimationsIfNeeded() }
        .onChange(of: phase.isActive) { _, _ in startAnimationsIfNeeded() }
        .onDisappear { stopAnimations() }
    }

    private var isFailed: Bool {
        if case .failed = phase { return true }
        return false
    }

    private var iconTint: Color {
        if isFailed { return Brand.warning }
        return phase.isActive ? Brand.accent : Brand.muted
    }

    private var iconBgColor: Color {
        if isFailed { return Brand.warning.opacity(0.14) }
        return phase.isActive ? Brand.accent.opacity(0.16) : Brand.canvas
    }

    private var iconBorderColor: Color {
        if isFailed { return Brand.warning.opacity(0.36) }
        return phase.isActive ? Brand.accent.opacity(0.45) : Brand.hairline
    }
}

private func shortProjectLabel(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
        return nil
    }
    let parts = trimmed.split(separator: "/").map(String.init).filter { !$0.isEmpty }
    return parts.last ?? trimmed
}

private final class FirstMouseHostingView<Content: View>: NSHostingView<Content> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

private final class AlertHUDPanel: NSPanel {
    var allowsKeyFocus: Bool = false

    override var canBecomeKey: Bool { allowsKeyFocus }
    override var canBecomeMain: Bool { false }
}

private struct VisualEffectBlur: NSViewRepresentable {
    var material: NSVisualEffectView.Material = .hudWindow
    var blendingMode: NSVisualEffectView.BlendingMode = .behindWindow
    var cornerRadius: CGFloat = 20

    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = material
        view.blendingMode = blendingMode
        view.state = .active
        view.wantsLayer = true
        view.layer?.cornerRadius = cornerRadius
        view.layer?.cornerCurve = .continuous
        view.layer?.masksToBounds = true
        return view
    }

    func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
        nsView.material = material
        nsView.blendingMode = blendingMode
        nsView.wantsLayer = true
        nsView.layer?.cornerRadius = cornerRadius
        nsView.layer?.cornerCurve = .continuous
        nsView.layer?.masksToBounds = true
    }
}

@MainActor
final class AlertHUDController: ObservableObject {
    @Published var items: [ApprovalEntry] = []
    @Published var pendingPair: PendingRemoteDevice?
    @Published var pendingPairBusy: Bool = false
    @Published var expandedInputKey: String?
    @Published var draftNotes: [String: String] = [:]
    @Published var hoveredKeys: Set<String> = []
    @Published var selectedOptions: [String: String] = [:]

    let onApprove: (ApprovalEntry, String?) -> Void
    let onDeny: (ApprovalEntry, String?) -> Void
    let onSelectOption: (ApprovalEntry, NativeOptionEntry) -> Void
    let onReply: (ApprovalEntry, String) -> Void
    let onJump: (ApprovalEntry) -> Void
    let onDismiss: (ApprovalEntry) -> Void
    let pendingPairPermissions: PendingPairPermissions
    let onConfirmPair: (UInt16) -> Void
    let onCancelPair: () -> Void

    private var panel: AlertHUDPanel?
    private var hostingView: FirstMouseHostingView<AlertHUDStackView>?
    private var autoHideTimers: [String: Timer] = [:]
    private let panelWidth: CGFloat = 432

    init(
        pendingPairPermissions: PendingPairPermissions,
        onApprove: @escaping (ApprovalEntry, String?) -> Void,
        onDeny: @escaping (ApprovalEntry, String?) -> Void,
        onSelectOption: @escaping (ApprovalEntry, NativeOptionEntry) -> Void,
        onReply: @escaping (ApprovalEntry, String) -> Void,
        onJump: @escaping (ApprovalEntry) -> Void,
        onDismiss: @escaping (ApprovalEntry) -> Void,
        onConfirmPair: @escaping (UInt16) -> Void = { _ in },
        onCancelPair: @escaping () -> Void = {}
    ) {
        self.pendingPairPermissions = pendingPairPermissions
        self.onApprove = onApprove
        self.onDeny = onDeny
        self.onSelectOption = onSelectOption
        self.onReply = onReply
        self.onJump = onJump
        self.onDismiss = onDismiss
        self.onConfirmPair = onConfirmPair
        self.onCancelPair = onCancelPair
    }

    func updatePendingPair(_ device: PendingRemoteDevice) {
        if pendingPair?.id != device.id { pendingPairBusy = false }
        pendingPair = device
    }

    func presentPendingPair(_ device: PendingRemoteDevice) {
        guard pendingPair != device else { return }
        updatePendingPair(device)
        ensurePanel()
        relayout()
    }

    func setPendingPairBusy(_ busy: Bool) {
        pendingPairBusy = busy
        relayout()
    }

    func clearPendingPair() {
        guard pendingPair != nil || pendingPairBusy else { return }
        pendingPair = nil
        pendingPairBusy = false
        relayout()
    }

    func present(_ item: ApprovalEntry) {
        let key = item.stableAlertKey
        if let idx = items.firstIndex(where: { $0.stableAlertKey == key }) {
            items[idx] = item
        } else {
            items.insert(item, at: 0)
        }
        ensurePanel()
        scheduleAutoHide(for: item)
        relayout()
    }

    func reconcile(liveKeys: Set<String>) {
        let stale = items.filter { !liveKeys.contains($0.stableAlertKey) }
        guard !stale.isEmpty else { return }
        for item in stale {
            let key = item.stableAlertKey
            autoHideTimers[key]?.invalidate()
            autoHideTimers.removeValue(forKey: key)
            hoveredKeys.remove(key)
            draftNotes.removeValue(forKey: key)
            selectedOptions.removeValue(forKey: key)
            if expandedInputKey == key { expandedInputKey = nil }
        }
        items.removeAll { !liveKeys.contains($0.stableAlertKey) }
        relayout()
    }

    func dismiss(alertKey: String) {
        autoHideTimers[alertKey]?.invalidate()
        autoHideTimers.removeValue(forKey: alertKey)
        hoveredKeys.remove(alertKey)
        draftNotes.removeValue(forKey: alertKey)
        selectedOptions.removeValue(forKey: alertKey)
        if expandedInputKey == alertKey { expandedInputKey = nil }
        items.removeAll { $0.stableAlertKey == alertKey }
        relayout()
    }

    func setHovered(_ key: String, hovered: Bool) {
        if hovered {
            hoveredKeys.insert(key)
            autoHideTimers[key]?.invalidate()
            autoHideTimers.removeValue(forKey: key)
        } else {
            hoveredKeys.remove(key)
            if let item = items.first(where: { $0.stableAlertKey == key }), expandedInputKey != key {
                scheduleAutoHide(for: item)
            }
        }
    }

    func toggleInput(for key: String) {
        if expandedInputKey == key {
            expandedInputKey = nil
            panel?.allowsKeyFocus = false
            if let item = items.first(where: { $0.stableAlertKey == key }) {
                scheduleAutoHide(for: item)
            }
        } else {
            expandedInputKey = key
            autoHideTimers[key]?.invalidate()
            autoHideTimers.removeValue(forKey: key)
            panel?.allowsKeyFocus = true
            panel?.makeKey()
        }
        relayout()
    }

    func selectNativeOption(for item: ApprovalEntry, option: NativeOptionEntry) {
        let key = item.stableAlertKey
        dismiss(alertKey: key)
        onSelectOption(item, option)
    }

    func submitSteer(for item: ApprovalEntry, decision: String) {
        let key = item.stableAlertKey
        let note = (draftNotes[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        dismiss(alertKey: key)
        switch decision {
        case "approve": onApprove(item, note.isEmpty ? nil : note)
        case "deny": onDeny(item, note.isEmpty ? nil : note)
        default:
            if !note.isEmpty {
                onReply(item, note)
            }
        }
    }

    private func scheduleAutoHide(for item: ApprovalEntry) {
        let key = item.stableAlertKey
        autoHideTimers[key]?.invalidate()
        guard !hoveredKeys.contains(key), expandedInputKey != key else { return }
        let timeout: TimeInterval = item.isQuestion ? 18 : 28
        autoHideTimers[key] = Timer.scheduledTimer(withTimeInterval: timeout, repeats: false) { [weak self] _ in
            Task { @MainActor in
                self?.dismiss(alertKey: key)
            }
        }
    }

    private func ensurePanel() {
        guard panel == nil else { return }
        let p = AlertHUDPanel(
            contentRect: NSRect(x: 0, y: 0, width: panelWidth, height: 140),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        p.level = .floating
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false
        p.hidesOnDeactivate = false
        let root = AlertHUDStackView(hud: self)
        let host = FirstMouseHostingView(rootView: root)
        host.frame = NSRect(x: 0, y: 0, width: panelWidth, height: 140)
        p.contentView = host
        self.panel = p
        self.hostingView = host
    }

    private func relayout() {
        guard let panel, let host = hostingView else { return }
        if items.isEmpty && pendingPair == nil {
            panel.allowsKeyFocus = false
            panel.orderOut(nil)
            return
        }
        let appearanceRaw = UserDefaults.standard.string(forKey: "edith.appearance") ?? AppAppearance.system.rawValue
        let appearance = AppAppearance(rawValue: appearanceRaw) ?? .system
        switch appearance {
        case .system: panel.appearance = nil
        case .light: panel.appearance = NSAppearance(named: .aqua)
        case .dark: panel.appearance = NSAppearance(named: .darkAqua)
        }
        host.rootView = AlertHUDStackView(hud: self)
        host.layoutSubtreeIfNeeded()
        let fitted = host.fittingSize
        let height = max(110, min(740, fitted.height))
        let screen = NSScreen.main ?? NSScreen.screens.first
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        // Offset panel by the transparent shadow padding so the visible card stays 14pt from top-right.
        let frame = NSRect(
            x: visible.maxX - panelWidth + 10,
            y: visible.maxY - height - 4,
            width: panelWidth,
            height: height
        )
        panel.setFrame(frame, display: true, animate: !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
        if !panel.isVisible {
            panel.orderFrontRegardless()
        }
    }
}

private struct AlertHUDStackView: View {
    @ObservedObject var hud: AlertHUDController
    @AppStorage("edith.appearance") private var appearanceRaw: String = AppAppearance.system.rawValue

    private var appearance: AppAppearance {
        AppAppearance(rawValue: appearanceRaw) ?? .system
    }

    var body: some View {
        let visibleItems = Array(hud.items.prefix(hud.pendingPair != nil ? 1 : 2))
        let extraCount = max(0, hud.items.count - visibleItems.count)

        VStack(alignment: .trailing, spacing: 10) {
            if let pair = hud.pendingPair {
                PairingHUDCardView(hud: hud, permissions: hud.pendingPairPermissions, device: pair)
            }
            ForEach(visibleItems, id: \.stableAlertKey) { item in
                AlertHUDCardView(hud: hud, item: item)
            }
            if extraCount > 0 {
                Text("+\(extraCount) more in Edith menu bar")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(Brand.muted)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(
                        ZStack {
                            VisualEffectBlur(material: .hudWindow, blendingMode: .behindWindow, cornerRadius: 999)
                            Brand.surface.opacity(0.76)
                        }
                    )
                    .clipShape(Capsule())
                    .overlay(Capsule().strokeBorder(Brand.hairline, lineWidth: 1))
            }
        }
        .padding(.top, 10)
        .padding(.horizontal, 24)
        .padding(.bottom, 28)
        .frame(width: 432, alignment: .trailing)
        .preferredColorScheme(appearance.colorScheme)
    }
}

private struct PairingHUDCardView: View {
    @ObservedObject var hud: AlertHUDController
    @ObservedObject var permissions: PendingPairPermissions
    let device: PendingRemoteDevice
    private var busy: Bool { hud.pendingPairBusy || permissions.submitting }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(nsImage: EdithBrandIcon.menuBarTemplate(online: true))
                    .resizable()
                    .scaledToFit()
                    .frame(width: 22, height: 22)
                    .padding(7)
                    .background(Brand.accent.opacity(0.14))
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(device.label) wants to pair")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Brand.ink)
                        .lineLimit(1)
                        .help(device.label)
                    Text("Pairing request")
                        .font(.system(size: 11))
                        .foregroundStyle(Brand.muted)
                }
                Spacer(minLength: 4)
                Button {
                    hud.onCancelPair()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(Brand.muted)
                        .frame(width: 22, height: 22)
                        .background(Brand.raised.opacity(0.85))
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(busy)
            }

            Text("Confirm on this Mac to sign in and grant encrypted remote access.")
                .font(.system(size: 12))
                .foregroundStyle(Brand.ink.opacity(0.9))
                .fixedSize(horizontal: false, vertical: true)

            PendingPairControls(permissions: permissions, isDisabled: busy)

            HStack(spacing: 8) {
                Button {
                    hud.onConfirmPair(permissions.selectedCapsMask)
                } label: {
                    Text(busy ? "Confirming…" : "Confirm & Connect")
                        .font(.system(size: 12, weight: .semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 7)
                        .background(Brand.accent)
                        .foregroundStyle(Brand.accentInk)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(busy)
                Button {
                    hud.onCancelPair()
                } label: {
                    Text("Cancel")
                        .font(.system(size: 12, weight: .medium))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(Brand.raised.opacity(0.9))
                        .foregroundStyle(Brand.ink)
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Brand.hairline, lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(busy)
            }
        }
        .padding(14)
        .frame(width: 384, alignment: .leading)
        .background(
            ZStack {
                VisualEffectBlur(material: .hudWindow, blendingMode: .behindWindow, cornerRadius: 18)
                Brand.surface.opacity(0.86)
            }
        )
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(Brand.hairline, lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.28), radius: 18, x: 0, y: 10)
    }
}

private struct AlertHUDCardView: View {
    @ObservedObject var hud: AlertHUDController
    let item: ApprovalEntry
    @FocusState private var inputFocused: Bool

    private var alertKey: String { item.stableAlertKey }
    private var inputOpen: Bool { hud.expandedInputKey == alertKey }
    private var who: String {
        let label = item.agentLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !label.isEmpty { return label }
        let harness = item.harness?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return harness.isEmpty ? "Agent" : harness
    }
    private var shortProject: String? { shortProjectLabel(item.project) }
    private var subtitleLine: String {
        let host = item.hostAppLabel.map { " · \($0)" } ?? ""
        if item.isQuestion { return "Question\(host)" }
        let tool = item.tool?.trimmingCharacters(in: .whitespacesAndNewlines)
        let verb = (tool.flatMap { $0.isEmpty ? nil : "Approve \($0)" }) ?? "Needs approval"
        return "\(verb)\(host)"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(alignment: .top, spacing: 10) {
                ProviderLogoMark(harness: item.harness, label: item.agentLabel, size: 34, isLive: true)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(who)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(Brand.ink)
                            .lineLimit(1)
                        if let shortProject {
                            Text(shortProject)
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(Brand.accent)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Brand.accent.opacity(0.12))
                                .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                                .lineLimit(1)
                        }
                    }
                    Text(subtitleLine)
                        .font(.system(size: 11))
                        .foregroundStyle(Brand.muted)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                .onTapGesture {
                    hud.dismiss(alertKey: alertKey)
                    hud.onJump(item)
                }
                Spacer(minLength: 4)
                Button {
                    hud.dismiss(alertKey: alertKey)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(Brand.muted)
                        .frame(width: 22, height: 22)
                        .background(Brand.raised.opacity(0.85))
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .help("Hide popup (stays in Notification Center)")
            }

            if item.isQuestion {
                let cleaned = MarkdownFormatter.notificationBody(item.subtitle, options: [], maxChars: 240)
                if !cleaned.isEmpty {
                    Text(cleaned)
                        .font(.system(size: 12))
                        .foregroundStyle(Brand.ink.opacity(0.92))
                        .lineSpacing(3)
                        .lineLimit(4)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                        .onTapGesture {
                            hud.dismiss(alertKey: alertKey)
                            hud.onJump(item)
                        }
                }
                if !item.displayNativeOptions.isEmpty {
                    VStack(spacing: 5) {
                        ForEach(Array(item.displayNativeOptions.prefix(6).enumerated()), id: \.element.id) { idx, opt in
                            NativeOptionRowButton(option: opt, index: idx) {
                                if opt.interactive {
                                    hud.selectNativeOption(for: item, option: opt)
                                } else {
                                    hud.selectedOptions[alertKey] = opt.label
                                    hud.draftNotes[alertKey] = opt.label
                                    if !inputOpen { hud.toggleInput(for: alertKey) }
                                }
                            }
                        }
                    }
                }
            } else {
                let cmd = (item.command ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !cmd.isEmpty {
                    Text("$ \(cmd)")
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(Brand.ink)
                        .lineLimit(2)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 7)
                        .background(Brand.canvas.opacity(0.85))
                        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Brand.hairline, lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                let reasonText = MarkdownFormatter.notificationBody(item.cleanedContextNote ?? item.subtitle, maxChars: 140)
                if !reasonText.isEmpty && reasonText != cmd {
                    Text(reasonText)
                        .font(.system(size: 11.5))
                        .foregroundStyle(Brand.muted)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                        .onTapGesture {
                            hud.dismiss(alertKey: alertKey)
                            hud.onJump(item)
                        }
                }
            }

            if item.isQuestion {
                HStack(spacing: 7) {
                    Button {
                        hud.dismiss(alertKey: alertKey)
                        hud.onJump(item)
                    } label: {
                        Text(item.hostAppLabel.map { "Jump to \($0)" } ?? "Jump to Agent")
                            .font(.system(size: 11.5, weight: .semibold))
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(Brand.accent)
                            .foregroundStyle(Brand.accentInk)
                            .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                    }
                    .buttonStyle(.plain)

                    Button {
                        hud.toggleInput(for: alertKey)
                    } label: {
                        Text("Reply…")
                            .font(.system(size: 11.5, weight: .medium))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(Brand.raised)
                            .foregroundStyle(Brand.ink)
                            .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(Brand.hairline, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                    }
                    .buttonStyle(.plain)

                    Spacer()

                    Button {
                        hud.dismiss(alertKey: alertKey)
                        hud.onDismiss(item)
                    } label: {
                        Text("Dismiss")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(Brand.muted)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 5)
                    }
                    .buttonStyle(.plain)
                }
            } else {
                VStack(spacing: 6) {
                    VStack(spacing: 5) {
                        ForEach(Array(item.displayNativeOptions.prefix(6).enumerated()), id: \.element.id) { idx, opt in
                            NativeOptionRowButton(option: opt, index: idx) {
                                hud.selectNativeOption(for: item, option: opt)
                            }
                        }
                    }

                    HStack(spacing: 7) {
                        Button {
                            hud.dismiss(alertKey: alertKey)
                            hud.onJump(item)
                        } label: {
                            Text(item.hostAppLabel.map { "Jump to \($0)" } ?? "Jump")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(Brand.muted)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 4)
                        }
                        .buttonStyle(.plain)

                        Spacer()

                        Button {
                            hud.toggleInput(for: alertKey)
                        } label: {
                            Text("Steer…")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(Brand.muted)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 4)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            if inputOpen {
                HStack(spacing: 6) {
                    TextField(
                        item.isQuestion ? "Queue a reply for \(who)…" : "Optional steering note…",
                        text: Binding(
                            get: { hud.draftNotes[alertKey] ?? "" },
                            set: { hud.draftNotes[alertKey] = $0 }
                        )
                    )
                    .textFieldStyle(.plain)
                    .font(.system(size: 11.5))
                    .foregroundStyle(Brand.ink)
                    .focused($inputFocused)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 6)
                    .background(Brand.canvas)
                    .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Brand.hairline, lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .onSubmit {
                        hud.submitSteer(for: item, decision: item.isQuestion ? "dismiss" : "approve")
                    }

                    Button {
                        hud.submitSteer(for: item, decision: item.isQuestion ? "dismiss" : "approve")
                    } label: {
                        Text(item.isQuestion ? "Send" : "Apply")
                            .font(.system(size: 11, weight: .semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(Brand.accent)
                            .foregroundStyle(Brand.accentInk)
                            .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
                .onAppear {
                    inputFocused = true
                }
            }
        }
        .padding(14)
        .frame(width: 384)
        .background(
            ZStack {
                VisualEffectBlur(material: .hudWindow, blendingMode: .behindWindow, cornerRadius: 20)
                Brand.surface.opacity(0.76)
            }
        )
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .strokeBorder(Brand.hairline, lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.18), radius: 14, x: 0, y: 7)
        .onHover { hovering in
            hud.setHovered(alertKey, hovered: hovering)
        }
    }
}

private struct PairingQRCodeView: View {
    let payload: String
    private static let context = CIContext()

    private var image: NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(payload.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        guard let cgImage = Self.context.createCGImage(scaled, from: scaled.extent) else { return nil }
        return NSImage(cgImage: cgImage, size: NSSize(width: scaled.extent.width, height: scaled.extent.height))
    }

    var body: some View {
        Group {
            if let image {
                Image(nsImage: image)
                    .interpolation(.none)
                    .resizable()
                    .scaledToFit()
            } else {
                Image(systemName: "qrcode")
                    .font(.system(size: 40))
                    .foregroundStyle(.black.opacity(0.6))
            }
        }
        .frame(width: 120, height: 120)
        .padding(8)
        .background(Color.white)
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Brand.hairline, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .accessibilityLabel("Pairing QR code")
    }
}

@main
struct EngramMenuBarApp: App {
    @StateObject private var controller = DaemonController()

    var body: some Scene {
        MenuBarExtra {
            MenuBarPopoverView(controller: controller)
        } label: {
            let pendingCount = (controller.overview?.approvals.filter {
                $0.isRemoteControl && !controller.dismissedApprovalIds.contains($0.id)
            }.count ?? 0) + (controller.remoteStatus?.pendingDevice != nil ? 1 : 0)
            HStack(spacing: 3) {
                Image(nsImage: EdithBrandIcon.menuBarTemplate(online: controller.overview?.ok == true))
                    .accessibilityLabel("Edith")
                if pendingCount > 0 {
                    Text("\(pendingCount)")
                }
            }
        }
        .menuBarExtraStyle(.window)
    }
}
