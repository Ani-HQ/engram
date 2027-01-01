import AppKit
import Combine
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

    func resetSummary(now: Date = Date()) -> String? {
        if expired { return "Reset · awaiting next turn" }
        guard let raw = resetsAt, !raw.isEmpty else {
            return remainingPercent >= 100 ? "Full quota" : nil
        }
        let frac = ISO8601DateFormatter()
        frac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        guard let date = frac.date(from: raw) ?? plain.date(from: raw) else { return nil }
        let secs = max(0, Int(date.timeIntervalSince(now)))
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

    var resetSummary: String? {
        resetSummary(now: Date())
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
    let computerName: String?
    let cacheEntries: Int
    let walPending: Int
    let walFailed: Int
    let catalogVersion: Int

    enum CodingKeys: String, CodingKey {
        case version, pid, backend, cloudConfigured, companionLinked, host
        case computerName
        case computerNameSnake = "computer_name"
        case cacheEntries, walPending, walFailed, catalogVersion
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decode(String.self, forKey: .version)
        pid = try c.decode(Int.self, forKey: .pid)
        backend = try c.decode(String.self, forKey: .backend)
        cloudConfigured = try c.decode(Bool.self, forKey: .cloudConfigured)
        companionLinked = try c.decode(Bool.self, forKey: .companionLinked)
        host = try c.decodeIfPresent(String.self, forKey: .host)
        computerName = try c.decodeIfPresent(String.self, forKey: .computerName)
            ?? c.decodeIfPresent(String.self, forKey: .computerNameSnake)
        cacheEntries = try c.decode(Int.self, forKey: .cacheEntries)
        walPending = try c.decode(Int.self, forKey: .walPending)
        walFailed = try c.decode(Int.self, forKey: .walFailed)
        catalogVersion = try c.decode(Int.self, forKey: .catalogVersion)
    }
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
    let group: String?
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

    var agentGroup: EdithAgentGroup {
        EdithAgentCatalog.group(for: harness, explicitGroup: group, category: category)
    }

    var friendlyLabel: String {
        EdithAgentCatalog.friendlyLabel(for: harness, fallback: label)
    }

    enum CodingKeys: String, CodingKey {
        case harness, label, category, group, iconSymbol, installed, connected
        case connectionMode, configPath, detectedVia, connectionId, tokenName
        case accessMode, spheres, canManageScope, launchMode, promptAutoInjected
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        harness = try c.decode(String.self, forKey: .harness)
        label = try c.decode(String.self, forKey: .label)
        category = try c.decode(String.self, forKey: .category)
        group = try c.decodeIfPresent(String.self, forKey: .group)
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

enum SessionPresenceState: Equatable {
    case working
    case waiting
    case blocked
    case recentContact
    case staleWorking
    case unverified
}

struct SessionLiveActivity: Decodable, Equatable {
    let phase: String
    let detail: String?
    let tool: String?
    let sinceMs: Int64?
    let latestFeed: String?

    var isWorking: Bool {
        switch phase.lowercased() {
        case "working", "running", "generating", "thinking", "running_tool", "responding":
            return true
        default:
            return false
        }
    }

    var displayLabel: String {
        if let detail, !detail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return detail
        }
        switch phase.lowercased() {
        case "running_tool":
            return tool.map { "Running \($0)" } ?? "Running tool…"
        case "thinking":
            return "Thinking…"
        case "generating":
            return "Generating…"
        case "responding":
            return "Responding…"
        case "waiting":
            return "Waiting for you"
        default:
            return "Idle"
        }
    }
}

struct SessionFeedLine: Decodable, Equatable, Identifiable {
    let role: String
    let title: String?
    let text: String
    let timestampMs: Int64

    var id: String { "\(timestampMs):\(role):\(text.prefix(24))" }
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
    let liveActivity: SessionLiveActivity?
    let recentFeed: [SessionFeedLine]?

    init(
        repoKey: String,
        cwd: String,
        runtime: String,
        label: String,
        sessionId: String?,
        lastEvent: String,
        lastSeenMs: Int64,
        recentTools: [String],
        terminal: TerminalFocusInfo?,
        sessionState: String?,
        lastSummary: String?,
        subagentCount: Int?,
        liveActivity: SessionLiveActivity? = nil,
        recentFeed: [SessionFeedLine]? = nil
    ) {
        self.repoKey = repoKey
        self.cwd = cwd
        self.runtime = runtime
        self.label = label
        self.sessionId = sessionId
        self.lastEvent = lastEvent
        self.lastSeenMs = lastSeenMs
        self.recentTools = recentTools
        self.terminal = terminal
        self.sessionState = sessionState
        self.lastSummary = lastSummary
        self.subagentCount = subagentCount
        self.liveActivity = liveActivity
        self.recentFeed = recentFeed
    }

    var latestFeedText: String? {
        if let line = recentFeed?.last?.text.trimmingCharacters(in: .whitespacesAndNewlines), !line.isEmpty {
            return line
        }
        if let line = liveActivity?.latestFeed?.trimmingCharacters(in: .whitespacesAndNewlines), !line.isEmpty {
            return line
        }
        return nil
    }

    var groupKey: String {
        "\(runtime.lowercased())::\(repoKey)"
    }

    func presenceState(now: Date = Date()) -> SessionPresenceState {
        if lastEvent == "CloudMcpContact" {
            return .recentContact
        }
        switch sessionState?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "blocked":
            return .blocked
        case "waiting":
            return .waiting
        case "working", "running", "active":
            let nowMs = Int64(now.timeIntervalSince1970 * 1000)
            if lastSeenMs > 0 && nowMs - lastSeenMs > 15 * 60 * 1000 {
                return .staleWorking
            }
            return .working
        default:
            return .unverified
        }
    }

    var effectiveState: String {
        switch presenceState() {
        case .blocked: return "blocked"
        case .waiting: return "waiting"
        case .working: return "working"
        case .recentContact: return "recent_contact"
        case .staleWorking: return "stale"
        case .unverified: return "unverified"
        }
    }

    var hostAppLabel: String? {
        friendlyHostAppLabel(from: terminal)
    }

    var repoName: String {
        let name = URL(fileURLWithPath: cwd).lastPathComponent
        return name.isEmpty ? "workspace" : name
    }

    func relativeLastSeen(now: Date = Date()) -> String? {
        guard lastSeenMs > 0 else { return nil }
        let secs = max(0, Int(now.timeIntervalSince1970 - Double(lastSeenMs) / 1000.0))
        if secs < 60 { return "Just now" }
        if secs < 3600 { return "\(secs / 60)m ago" }
        if secs < 86400 { return "\(secs / 3600)h ago" }
        return "\(secs / 86400)d ago"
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

    var isTerminalConfirmation: Bool {
        guard isQuestion else { return false }
        return tool == "agy_cli_confirm" || tool == "pty_prompt"
    }

    var isReadOnlyTerminalConfirmation: Bool {
        isTerminalConfirmation && !hasInteractiveQuestionOptions
    }

    var cleanCommandText: String? {
        guard let raw = command?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        return raw
    }

    var displayNativeOptions: [NativeOptionEntry] {
        if isReadOnlyTerminalConfirmation {
            return []
        }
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

    func relativeAge(now: Date = Date()) -> String? {
        guard let date = createdDate else { return nil }
        let secs = max(0, Int(now.timeIntervalSince(date)))
        if secs < 60 { return "\(secs)s ago" }
        if secs < 3600 { return "\(secs / 60)m ago" }
        if secs < 86400 { return "\(secs / 3600)h ago" }
        return "\(secs / 86400)d ago"
    }

    var relativeAge: String? {
        relativeAge(now: Date())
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

enum AppAppearance: String, CaseIterable {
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

    var nsAppearance: NSAppearance? {
        switch self {
        case .system: return nil
        case .light: return NSAppearance(named: .aqua)
        case .dark: return NSAppearance(named: .darkAqua)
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
struct EdithMarkShape: Shape {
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
            return "Edith on this Mac is paused"
        case .checking:
            return "Checking Edith on this Mac…"
        case .launching:
            return "Starting Edith on this Mac…"
        case .waitingForSocket:
            return "Finishing startup…"
        case .loadingWorkspace:
            return "Loading your AI apps and workspace…"
        case .failed:
            return "Couldn’t start Edith on this Mac"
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
    struct ScopeSaveError: Equatable {
        let message: String
        let connectionId: String
        let tokenName: String?
        let accessMode: String
        let spheres: [String]
    }

    struct ActionFeedback: Equatable {
        enum Tone: Equatable {
            case neutral
            case accent
            case warning
            case danger
        }

        let tone: Tone
        let message: String
    }

    struct RemoteActionError: Equatable {
        enum Action: Equatable {
            case pair
            case cancel
            case revoke(deviceId: String)
        }

        let action: Action
        let title: String
        let message: String
    }

    @Published var overview: AdminOverview?
    @Published var lastMessage: String = "Checking Edith on this Mac…"
    @Published var actionFeedback: ActionFeedback?
    @Published var isBusy: Bool = false
    @Published var busyHarnesses: Set<String> = []
    @Published var busyApprovalIds: Set<String> = []
    @Published var selectedHostPreset: HostPreset = .cloud
    @Published var customHost = ""
    var signInHost: String? { selectedHostPreset.origin(customHost: customHost) }
    @Published var ruleInput: String = ""
    @Published var compiledRule: CompiledRulePreview?
    @Published var isCompilingRule: Bool = false
    @Published var ruleError: String?
    @Published var showDelegateComposer: Bool = false
    @Published var delegateComposerDismissed: Bool = false
    @Published var scopeHints: [String: String] = [:]
    @Published var scopeSaveErrors: [String: ScopeSaveError] = [:]
    @Published var savingScopeConnectionIds: Set<String> = []
    @Published var pendingScopeOverrides: [String: (accessMode: String, spheres: [String])] = [:]
    @Published var delegatePrompt: String = ""
    @Published var delegateSphere: String = "work"
    @Published var delegateCwd: String = ""
    @Published var delegateTargetId: String = ""
    @Published var taskSelectedFolders: [String: String] = [:]
    @Published var customFolders: [WorkspaceFolderEntry] = []
    @Published var isLaunchingHandoff: Bool = false
    @Published var busyTaskId: String?
    @Published var busyDrainIds: Set<String> = []
    @Published var expandedSteerApprovalIds: Set<String> = []
    @Published var approvalSteerNotes: [String: String] = [:]
    @Published var approvalSaveRules: Set<String> = []
    @Published var dismissedApprovalIds: Set<String> = []
    @Published var expandedSteerSessionIds: Set<String> = []
    @Published var expandedFeedSessionIds: Set<String> = []
    @Published var expandedSessionGroups: Set<String> = []
    @Published var sessionSteerNotes: [String: String] = [:]
    @Published var sessionSaveRules: Set<String> = []
    @Published var busySessionSteerIds: Set<String> = []
    @Published var superAgentPrompt: String = ""
    @Published var superAgentBusy: Bool = false
    @Published var superAgentRoute: SuperAgentRoutePayload?
    @Published var superAgentConfirmed: String?
    @Published var superAgentError: String?
    @Published var hubBootPhase: HubBootPhase = .idle
    @Published var showRemotePairingCard: Bool = false
    @Published var remoteStatus: RemoteStatusResponse?
    @Published var isRemoteBusy: Bool = false
    @Published var remoteError: String?
    @Published var remoteActionError: RemoteActionError?
    @Published private(set) var remotePollError: String?
    @Published var signInError: String?
    let pendingPairPermissions = PendingPairPermissions()
    let remoteCapsStore = RemoteCapsStore()
    @Published var remoteWrapStatus: RemoteWrapStatus?
    @Published var isWrapBusy = false
    @Published var wrapError: String?
    @Published var ideBridgeStatus: IdeBridgeStatus?
    @Published var isIdeBridgeBusy = false
    @Published var ideBridgeUnavailable = false
    @Published var ideBridgeError: String?
    @Published var autoHandoffOnSleep: Bool = false
    @Published var selectedHandoffTargetId: String?
    @Published var handoffHostTargets: [HandoffHostTarget] = []
    @Published var isLoadingHandoffTargets = false
    @Published var isDispatchingHandoff = false
    @Published var handoffUnavailable = false
    @Published var handoffStatusMessage: String?
    @Published var handoffError: String?
    @Published var acceptIncomingHandoffs: Bool = false
    @Published var isUpdatingAcceptHandoffs: Bool = false
    @Published var handoffSettingsUnavailable: Bool = false
    @Published var remoteSyncNotice: String?
    @Published var revokingDeviceIds: Set<String> = []

    static let autoHandoffKey = "edith.autoHandoffOnSleep"
    static let handoffTargetKey = "edith.handoffTargetHostId"
    static let sleepHandoffTimeout: TimeInterval = 3.0

    private let defaults: UserDefaults
    let powerKeepAwake: PowerKeepAwakeManager
    let desktopBridge: DesktopBridgeController
    let welcomeWindow: EdithWelcomeWindowController
    let updateChecker = AppUpdateChecker()

    private var hasEvaluatedInitialWelcome = false

    private var actionFeedbackClearTask: Task<Void, Never>?
    private var remotePollID: UUID?
    private var wrapGeneration: UInt64 = 0
    private var wrapRetryTarget: Bool?
    private var ideBridgeGeneration: UInt64 = 0
    private var handoffGeneration: UInt64 = 0
    private var handoffSettingsGeneration: UInt64 = 0
    private var sleepObserver: NSObjectProtocol?
    private var childCancellables: Set<AnyCancellable> = []

    typealias RemoteReply = @MainActor (Int, Data?, Error?) -> Void
    typealias RemoteRequest = @MainActor (String, String, [String: Any]?, @escaping RemoteReply) -> Void
    private var injectedRemoteAdmin: RemoteRequest?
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
    private var overviewRefreshGeneration: UInt64 = 0
    private var pendingOverviewCompletions: [@MainActor () -> Void] = []
    private var consecutiveOverviewFailures: Int = 0
    private var bootGeneration: Int = 0
    private var seenLaunchedDrainIds = Set<String>()
    private var notificationBridge: AlertNotificationBridge?
    private var hudController: AlertHUDController?
    private var notifiedPendingDeviceId: String?
    private(set) var seenRemoteAlertKeys = Set<String>()
    private(set) var activeNotifiedKeys = Set<String>()
    private var recentRemoteAlertsByKey: [String: ApprovalEntry] = [:]
    private var hasSeededInitialAlerts = false
    private let port: Int = 41937

    private static var isRunningInsideAppBundle: Bool {
        Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil
    }

    // An injected remote transport can run without launching the daemon or notification UI.
    init(remoteAdmin: @escaping RemoteRequest, defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.powerKeepAwake = PowerKeepAwakeManager(defaults: defaults)
        self.desktopBridge = DesktopBridgeController(defaults: defaults)
        self.welcomeWindow = EdithWelcomeWindowController(defaults: defaults)
        self.autoHandoffOnSleep = defaults.bool(forKey: Self.autoHandoffKey)
        self.selectedHandoffTargetId = defaults.string(forKey: Self.handoffTargetKey)
        self.injectedRemoteAdmin = remoteAdmin
        self.remoteAdmin = remoteAdmin
        bindChildPublishers()
    }

    private func bindChildPublishers() {
        powerKeepAwake.objectWillChange
            .sink { [weak self] _ in
                Task { @MainActor in self?.objectWillChange.send() }
            }
            .store(in: &childCancellables)
        desktopBridge.objectWillChange
            .sink { [weak self] _ in
                Task { @MainActor in self?.objectWillChange.send() }
            }
            .store(in: &childCancellables)
        desktopBridge.onFocusChanged = { [weak self] focus in
            self?.dismissFocusedAlerts(using: focus)
        }
        updateChecker.objectWillChange
            .sink { [weak self] _ in
                Task { @MainActor in self?.objectWillChange.send() }
            }
            .store(in: &childCancellables)
        pendingPairPermissions.objectWillChange
            .sink { [weak self] _ in
                Task { @MainActor in self?.objectWillChange.send() }
            }
            .store(in: &childCancellables)
    }

    private func evaluateInitialWelcomeIfNeeded(isSignedIn: Bool) {
        guard !hasEvaluatedInitialWelcome else { return }
        hasEvaluatedInitialWelcome = true
        welcomeWindow.showIfNeeded(controller: self, isSignedIn: isSignedIn)
    }

    func attachHUDControllerForTesting(_ hud: AlertHUDController) {
        self.hudController = hud
    }

    func applyAppearance(_ appearance: AppAppearance) {
        hudController?.applyAppearance(appearance)
        welcomeWindow.applyAppearance(appearance)
    }

    func openWelcomeWindow(preferredStep: EdithWelcomeWindowController.Step? = nil) {
        welcomeWindow.open(controller: self, preferredStep: preferredStep)
    }

    func setActionFeedback(_ message: String, tone: ActionFeedback.Tone = .neutral, ttl: TimeInterval? = nil) {
        actionFeedbackClearTask?.cancel()
        actionFeedback = ActionFeedback(tone: tone, message: message)
        if let ttl {
            actionFeedbackClearTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(ttl * 1_000_000_000))
                guard !Task.isCancelled else { return }
                if self?.actionFeedback?.message == message {
                    self?.actionFeedback = nil
                }
            }
        }
    }

    func dismissActionFeedback() {
        actionFeedbackClearTask?.cancel()
        actionFeedback = nil
    }

    init() {
        self.defaults = .standard
        self.powerKeepAwake = PowerKeepAwakeManager(defaults: .standard)
        self.desktopBridge = DesktopBridgeController(defaults: .standard)
        self.welcomeWindow = EdithWelcomeWindowController(defaults: .standard)
        self.autoHandoffOnSleep = UserDefaults.standard.bool(forKey: Self.autoHandoffKey)
        self.selectedHandoffTargetId = UserDefaults.standard.string(forKey: Self.handoffTargetKey)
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
                self.openAgentAndResolve(item, fromNotification: true)
            },
            onDismiss: { [weak self] item in
                guard let self else { return }
                self.dismissedApprovalIds.insert(item.id)
                if item.isQuestion {
                    self.resolveApproval(item, decision: "dismiss")
                } else if item.isRemoteControl {
                    // Release any blocking PermissionRequest hook so dismissing a HUD card
                    // hands control back to the agent terminal instead of freezing it.
                    self.resolveApproval(item, decision: "passthrough")
                } else {
                    self.hudController?.dismiss(alertKey: item.stableAlertKey)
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
        bindChildPublishers()
        sleepObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.willSleepNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.handleSystemWillSleep()
            }
        }
        probeAndStartIfNeeded(userInitiated: false)
        if NSClassFromString("XCTestCase") == nil {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
                guard let self else { return }
                self.refreshHandoffTargets()
                self.refreshHandoffSettings()
                self.desktopBridge.start { [weak self] method, path, body, reply in
                    self?.sendAdmin(method: method, path: path, body: body, completion: reply)
                }
            }
        }
        pollTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.timerTick()
            }
        }
    }

    deinit {
        if let sleepObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(sleepObserver)
        }
        powerKeepAwake.releaseForShutdown()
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
        // While a live HUD card is visible, run one extra mid-tick refresh (~0.6s later)
        // so auto-approved or terminal-settled prompts vanish promptly.
        if !(hudController?.items.isEmpty ?? true) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                guard let self,
                      !self.hubBootPhase.isActive,
                      !self.isRefreshingOverview,
                      !(self.hudController?.items.isEmpty ?? true)
                else { return }
                self.refreshOverview()
            }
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
        withAnimation(EdithTokens.Motion.resolveSystem(.easeOut(duration: 0.2))) {
            hubBootPhase = .idle
        }
        lastMessage = "Edith on this Mac is paused"
    }

    func probeAndStartIfNeeded(userInitiated: Bool = true) {
        if hubBootPhase.isActive && !userInitiated { return }
        bootGeneration += 1
        let gen = bootGeneration
        withAnimation(EdithTokens.Motion.resolveSystem(.spring(response: 0.32, dampingFraction: 0.82))) {
            hubBootPhase = .checking
        }
        lastMessage = "Checking Edith on this Mac…"

        guard let url = URL(string: "http://127.0.0.1:\(port)/health") else {
            hubBootPhase = .failed("Invalid local connection address.")
            return
        }
        var req = URLRequest(url: url, timeoutInterval: 1.5)
        req.httpMethod = "GET"
        URLSession.shared.dataTask(with: req) { [weak self] data, resp, _ in
            Task { @MainActor in
                guard let self, self.bootGeneration == gen else { return }
                let ok = (resp as? HTTPURLResponse)?.statusCode == 200 && data != nil
                if ok {
                    withAnimation(EdithTokens.Motion.resolveSystem(.spring(response: 0.3, dampingFraction: 0.85))) {
                        self.hubBootPhase = .loadingWorkspace
                    }
                    self.lastMessage = "Loading your AI apps and workspace…"
                    self.refreshOverview(force: true, bootGen: gen)
                } else {
                    withAnimation(EdithTokens.Motion.resolveSystem(.spring(response: 0.3, dampingFraction: 0.85))) {
                        self.hubBootPhase = .launching
                    }
                    self.lastMessage = "Starting Edith on this Mac…"
                    if let launchErr = self.startDaemonIfNeeded() {
                        withAnimation(EdithTokens.Motion.resolveSystem(.easeOut(duration: 0.2))) {
                            self.hubBootPhase = .failed(launchErr)
                        }
                        self.lastMessage = launchErr
                        self.evaluateInitialWelcomeIfNeeded(isSignedIn: false)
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
            let reason = "Edith on this Mac took too long to start."
            hubBootPhase = .failed(reason)
            lastMessage = "Startup timed out"
            evaluateInitialWelcomeIfNeeded(isSignedIn: false)
            return
        }
        if spawnedDaemon, let proc = daemonProcess, !proc.isRunning {
            let status = proc.terminationStatus
            let reason = "Edith on this Mac stopped unexpectedly (code \(status))."
            hubBootPhase = .failed(reason)
            lastMessage = "Edith on this Mac stopped"
            evaluateInitialWelcomeIfNeeded(isSignedIn: false)
            return
        }
        hubBootPhase = .waitingForSocket(attempt: attempt)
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
                        withAnimation(EdithTokens.Motion.resolveSystem(.spring(response: 0.3, dampingFraction: 0.85))) {
                            self.hubBootPhase = .loadingWorkspace
                        }
                        self.lastMessage = "Loading your AI apps and workspace…"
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
            let msg = "Edith on this Mac isn’t installed yet. Reinstall Edith to fix this."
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
            lastMessage = "Starting Edith on this Mac…"
            return nil
        } catch {
            let msg = "Couldn’t start Edith on this Mac: \(error.localizedDescription)"
            lastMessage = msg
            return msg
        }
    }

    static func isHTTPSuccess(_ code: Int, error: Error?) -> Bool {
        error == nil && (200..<300).contains(code)
    }

    private func sendAdmin(
        method: String,
        path: String,
        body: [String: Any]? = nil,
        timeout: TimeInterval? = nil,
        completion: @escaping @Sendable (Int, Data?, Error?) -> Void
    ) {
        if let transport = injectedRemoteAdmin {
            transport(method, path, body) { code, data, error in
                completion(code, data, error)
            }
            return
        }
        guard let url = URL(string: "http://127.0.0.1:\(port)\(path)") else { return }
        guard let token = hubToken(), !token.isEmpty else {
            let err = NSError(
                domain: "computer.ani.engram.hub",
                code: 401,
                userInfo: [NSLocalizedDescriptionKey: "Waiting for Edith on this Mac to finish starting."]
            )
            completion(0, nil, err)
            return
        }
        let defaultTimeout: TimeInterval = path.hasPrefix("/admin/handoffs/") ? 18.0 : 10.0
        var req = URLRequest(url: url, timeoutInterval: timeout ?? defaultTimeout)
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

    func refreshOverview(force: Bool = false, bootGen: Int? = nil, completion: (@MainActor () -> Void)? = nil) {
        if isRefreshingOverview && !force { return }
        if let completion {
            pendingOverviewCompletions.append(completion)
        }
        overviewRefreshGeneration &+= 1
        let refreshGen = overviewRefreshGeneration
        isRefreshingOverview = true
        sendAdmin(method: "GET", path: "/admin/overview") { [weak self] code, data, error in
            Task { @MainActor in
                guard let self, refreshGen == self.overviewRefreshGeneration else { return }
                self.isRefreshingOverview = false
                if code == 200, let data, let decoded = try? JSONDecoder().decode(AdminOverview.self, from: data) {
                    self.consecutiveOverviewFailures = 0
                    // Periodic refreshes must leave a sign-in choice or draft in progress alone.
                    if let host = decoded.daemon.host, !host.isEmpty, host != self.overview?.daemon.host {
                        self.selectedHostPreset = HostPreset(rawValue: host) ?? .custom
                        if self.selectedHostPreset == .custom { self.customHost = host }
                    }
                    let previousWorkspaceId = self.overview?.workspace?.id
                    if !decoded.daemon.companionLinked || (previousWorkspaceId != nil && decoded.workspace?.id != previousWorkspaceId) {
                        self.pendingScopeOverrides.removeAll()
                    }
                    self.overview = decoded
                    self.powerKeepAwake.updateActiveSessionCount(decoded.activeSessions.count)
                    if !self.pendingScopeOverrides.isEmpty {
                        self.reconcilePendingScopeOverrides(with: decoded)
                    }
                    if bootGen == nil || bootGen == self.bootGeneration {
                        self.hubBootPhase = .idle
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
                        self.lastMessage = "\(wsName) · Linked"
                    } else if decoded.deviceAuth?.status == "pending" {
                        self.lastMessage = "Waiting for browser approval."
                    } else if decoded.daemon.cloudConfigured {
                        self.lastMessage = "Sign in to sync permissions and Spaces"
                    } else {
                        self.lastMessage = "Sign in to sync your workspace"
                    }
                    if decoded.daemon.companionLinked {
                        self.signInError = nil
                    }
                    self.welcomeWindow.handleSignedInTransition(isSignedIn: decoded.daemon.companionLinked)
                    self.evaluateInitialWelcomeIfNeeded(isSignedIn: decoded.daemon.companionLinked)
                } else {
                    self.consecutiveOverviewFailures += 1
                    let detail = error?.localizedDescription ?? (code > 0 ? "HTTP \(code)" : "Edith on this Mac isn’t responding")
                    if let bootGen, bootGen == self.bootGeneration {
                        withAnimation(EdithTokens.Motion.resolveSystem(.easeOut(duration: 0.2))) {
                            self.hubBootPhase = .failed(detail)
                        }
                        self.lastMessage = "Startup failed: \(detail)"
                        self.evaluateInitialWelcomeIfNeeded(isSignedIn: false)
                    } else if self.overview == nil || self.consecutiveOverviewFailures >= 3 {
                        withAnimation(EdithTokens.Motion.resolveSystem(.easeOut(duration: 0.2))) {
                            self.overview = nil
                        }
                        self.powerKeepAwake.updateActiveSessionCount(0)
                        self.lastMessage = "Edith offline: \(detail)"
                    }
                }
                let completions = self.pendingOverviewCompletions
                self.pendingOverviewCompletions.removeAll()
                for done in completions {
                    done()
                }
            }
        }
    }

    func startDeviceSignIn(host: String, connectAll: Bool = true) {
        isBusy = true
        signInError = nil
        lastMessage = "Starting browser sign-in..."
        sendAdmin(method: "POST", path: "/admin/device/start", body: [
            "host": host,
            "connectAll": connectAll,
        ]) { [weak self] code, data, error in
            Task { @MainActor in
                guard let self else { return }
                self.isBusy = false
                if code == 200,
                   let data,
                   let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let flow = json["deviceAuth"] as? [String: Any],
                   let uriStr = flow["verificationUriComplete"] as? String,
                   let uri = URL(string: uriStr) {
                    self.signInError = nil
                    NSWorkspace.shared.open(uri)
                    self.refreshOverview()
                } else {
                    let message = self.remoteFailure(
                        error,
                        data,
                        fallback: code > 0
                            ? "Could not start sign-in (HTTP \(code))."
                            : "Could not reach Edith on this Mac. Make sure Edith is running and try again."
                    )
                    self.signInError = message
                    self.lastMessage = message
                }
            }
        }
    }

    func connectAgent(_ harness: String) {
        guard busyHarnesses.insert(harness).inserted else { return }
        let displayName = overview?.localAgents.first(where: { $0.harness == harness })?.friendlyLabel
            ?? EdithAgentCatalog.friendlyLabel(for: harness)
        remoteAdmin("POST", "/admin/agents/connect", ["harness": harness]) { [weak self] code, _, error in
            guard let self else { return }
            self.busyHarnesses.remove(harness)
            if Self.isHTTPSuccess(code, error: error) {
                self.setActionFeedback("Connected \(displayName)", tone: .accent, ttl: 4)
            } else {
                self.setActionFeedback("Could not connect \(displayName)", tone: .danger)
            }
            self.refreshOverview()
        }
    }

    func connectAllInstalled() {
        isBusy = true
        sendAdmin(method: "POST", path: "/admin/agents/connect", body: ["allInstalled": true]) { [weak self] code, _, error in
            Task { @MainActor in
                guard let self else { return }
                self.isBusy = false
                if Self.isHTTPSuccess(code, error: error) {
                    self.setActionFeedback("Connected detected AI apps", tone: .accent, ttl: 4)
                } else {
                    self.setActionFeedback("Could not connect AI apps", tone: .danger)
                }
                self.refreshOverview()
            }
        }
    }

    func disconnectAgent(_ harness: String) {
        guard busyHarnesses.insert(harness).inserted else { return }
        let displayName = overview?.localAgents.first(where: { $0.harness == harness })?.friendlyLabel
            ?? EdithAgentCatalog.friendlyLabel(for: harness)
        remoteAdmin("POST", "/admin/agents/disconnect", ["harness": harness, "revokeToken": true]) { [weak self] code, _, error in
            guard let self else { return }
            self.busyHarnesses.remove(harness)
            if Self.isHTTPSuccess(code, error: error) {
                self.setActionFeedback("Disconnected \(displayName)", tone: .neutral, ttl: 4)
            } else {
                self.setActionFeedback("Could not disconnect \(displayName)", tone: .danger)
            }
            self.refreshOverview()
        }
    }

    private static func normalizedSpheres(_ spheres: [String]) -> Set<String> {
        if spheres.isEmpty || spheres.contains("all") {
            return ["all"]
        }
        return Set(spheres)
    }

    func effectiveScope(connectionId: String?, accessMode: String, spheres: [String]) -> (accessMode: String, spheres: [String]) {
        if let connectionId, let override = pendingScopeOverrides[connectionId] {
            return override
        }
        return (accessMode: accessMode, spheres: spheres)
    }

    private func reconcilePendingScopeOverrides(with overview: AdminOverview) {
        for (connectionId, override) in pendingScopeOverrides {
            let expectedSpheres = Self.normalizedSpheres(override.spheres)
            if let agent = overview.localAgents.first(where: { $0.connectionId == connectionId }) {
                if agent.accessMode == override.accessMode && Self.normalizedSpheres(agent.spheres) == expectedSpheres {
                    pendingScopeOverrides.removeValue(forKey: connectionId)
                }
            } else if let conn = overview.cloudConnections.first(where: { $0.id == connectionId }) {
                if conn.accessMode == override.accessMode && Self.normalizedSpheres(conn.spheres) == expectedSpheres {
                    pendingScopeOverrides.removeValue(forKey: connectionId)
                }
            }
        }
    }

    func toggleCompartmentScope(
        connectionId: String,
        tokenName: String?,
        accessMode: String,
        currentSpheres: [String],
        toggling slug: String
    ) {
        guard !savingScopeConnectionIds.contains(connectionId) else { return }
        let effective = effectiveScope(connectionId: connectionId, accessMode: accessMode, spheres: currentSpheres)
        let activeMode = effective.accessMode
        let activeSpheres = effective.spheres
        let allSelected = activeSpheres.contains("all") || activeSpheres.isEmpty
        if allSelected {
            scopeHints.removeValue(forKey: connectionId)
            updateScope(connectionId: connectionId, tokenName: tokenName, accessMode: activeMode, spheres: [slug])
            return
        }
        if activeSpheres.contains(slug) {
            let remaining = activeSpheres.filter { $0 != slug }
            guard !remaining.isEmpty else {
                scopeHints[connectionId] = "Choose another space or select All."
                return
            }
            scopeHints.removeValue(forKey: connectionId)
            updateScope(connectionId: connectionId, tokenName: tokenName, accessMode: activeMode, spheres: remaining)
        } else {
            scopeHints.removeValue(forKey: connectionId)
            let next = activeSpheres.filter { $0 != "all" } + [slug]
            updateScope(connectionId: connectionId, tokenName: tokenName, accessMode: activeMode, spheres: next)
        }
    }

    func updateScope(connectionId: String, tokenName: String?, accessMode: String, spheres: [String]) {
        guard savingScopeConnectionIds.insert(connectionId).inserted else { return }
        scopeHints.removeValue(forKey: connectionId)
        scopeSaveErrors.removeValue(forKey: connectionId)
        var payload: [String: Any] = [
            "connectionId": connectionId,
            "accessMode": accessMode,
            "spheres": spheres,
        ]
        if let tokenName, !tokenName.isEmpty {
            payload["tokenName"] = tokenName
        }
        remoteAdmin("POST", "/admin/permissions/scope", payload) { [weak self] code, _, error in
            guard let self else { return }
            if Self.isHTTPSuccess(code, error: error) {
                self.pendingScopeOverrides[connectionId] = (accessMode: accessMode, spheres: spheres)
                self.setActionFeedback("Permissions updated", tone: .accent, ttl: 4)
                self.refreshOverview(force: true) { [weak self] in
                    self?.savingScopeConnectionIds.remove(connectionId)
                }
            } else {
                self.savingScopeConnectionIds.remove(connectionId)
                let message = "Could not save permissions (HTTP \(code))."
                self.scopeSaveErrors[connectionId] = ScopeSaveError(
                    message: message,
                    connectionId: connectionId,
                    tokenName: tokenName,
                    accessMode: accessMode,
                    spheres: spheres
                )
                self.setActionFeedback(message, tone: .danger)
            }
        }
    }

    func retryScopeSave(connectionId: String) {
        guard let failed = scopeSaveErrors[connectionId] else { return }
        updateScope(
            connectionId: failed.connectionId,
            tokenName: failed.tokenName,
            accessMode: failed.accessMode,
            spheres: failed.spheres
        )
    }

    func previewRule() {
        guard !isCompilingRule else { return }
        let nl = ruleInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !nl.isEmpty else { return }
        isCompilingRule = true
        ruleError = nil
        sendAdmin(method: "POST", path: "/admin/policies/compile", body: ["nl": nl]) { [weak self] code, data, error in
            Task { @MainActor in
                guard let self else { return }
                self.isCompilingRule = false
                if Self.isHTTPSuccess(code, error: error),
                   let data,
                   let decoded = try? JSONDecoder().decode(CompileRuleResponse.self, from: data) {
                    guard self.ruleInput.trimmingCharacters(in: .whitespacesAndNewlines) == nl else { return }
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
        guard !isCompilingRule, let rule = compiledRule else { return }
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
        sendAdmin(method: "POST", path: "/admin/policies/save", body: payload) { [weak self] code, _, error in
            Task { @MainActor in
                guard let self else { return }
                self.isCompilingRule = false
                if Self.isHTTPSuccess(code, error: error) {
                    self.compiledRule = nil
                    self.ruleInput = ""
                    self.setActionFeedback("Privacy rule enabled", tone: .accent, ttl: 4)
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
        guard busyApprovalIds.insert(item.id).inserted else { return }
        let isPassiveHandoff = decision == "passthrough" || (item.isQuestion && decision == "dismiss")
        if isPassiveHandoff {
            dismissedApprovalIds.insert(item.id)
        }
        hudController?.markPending(alertKey: item.stableAlertKey)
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
        remoteAdmin("POST", "/admin/approvals/resolve", payload) { [weak self] code, data, error in
            guard let self else { return }
            self.busyApprovalIds.remove(item.id)
            if Self.isHTTPSuccess(code, error: error) || decision == "passthrough" {
                if Self.isRunningInsideAppBundle {
                    let center = UNUserNotificationCenter.current()
                    center.removeDeliveredNotifications(withIdentifiers: [item.stableAlertKey])
                    center.removePendingNotificationRequests(withIdentifiers: [item.stableAlertKey])
                    self.activeNotifiedKeys.remove(item.stableAlertKey)
                }
                self.hudController?.dismiss(alertKey: item.stableAlertKey)
                self.seenRemoteAlertKeys.insert(item.stableAlertKey)
                self.approvalSteerNotes.removeValue(forKey: item.id)
                self.approvalSaveRules.remove(item.id)
                self.expandedSteerApprovalIds.remove(item.id)
                if !openedAgent && decision != "passthrough" && decision != "dismiss" {
                    self.setActionFeedback(!steer.isEmpty ? "Decision and note sent" : "Decision saved", tone: .accent, ttl: 4)
                }
            } else {
                self.dismissedApprovalIds.remove(item.id)
                self.seenRemoteAlertKeys.remove(item.stableAlertKey)
                let serverError = data
                    .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                    .flatMap { $0["error"] as? String }
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .flatMap { $0.isEmpty ? nil : $0 }
                let message = serverError ?? "Could not apply decision (HTTP \(code))."
                self.hudController?.restore(item: item, alertKey: item.stableAlertKey, error: message)
                self.setActionFeedback(message, tone: .danger)
            }
            self.refreshOverview()
        }
    }

    func openAgentAndResolve(_ item: ApprovalEntry, fromNotification: Bool = false) {
        if item.isQuestion {
            resolveApproval(item, decision: "dismiss", openedAgent: true)
        } else if item.isRemoteControl {
            // Release any blocking PermissionRequest hook immediately so the native
            // terminal prompt renders in Warp / Claude / Codex as soon as it focuses.
            resolveApproval(item, decision: "passthrough", openedAgent: true)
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
        if !AlertHUDController.isRunningUnderXCTest, NSApp?.keyWindow != nil {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                NSApp?.keyWindow?.close()
            }
        }
    }

    func steerActiveSession(_ session: ActiveSessionEntry) {
        let note = (sessionSteerNotes[session.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !note.isEmpty else { return }
        guard busySessionSteerIds.insert(session.id).inserted else { return }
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
        remoteAdmin("POST", "/admin/sessions/steer", payload) { [weak self] code, _, error in
            guard let self else { return }
            self.busySessionSteerIds.remove(session.id)
            if Self.isHTTPSuccess(code, error: error) {
                self.sessionSteerNotes.removeValue(forKey: session.id)
                self.sessionSaveRules.remove(session.id)
                self.expandedSteerSessionIds.remove(session.id)
                self.setActionFeedback("Steering queued for \(session.label)", tone: .accent, ttl: 4)
            } else {
                self.setActionFeedback("Could not queue steering note", tone: .danger)
            }
            self.refreshOverview()
        }
    }

    func submitSuperAgentCommand() {
        let prompt = superAgentPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty, !superAgentBusy else { return }
        superAgentBusy = true
        superAgentError = nil
        superAgentConfirmed = nil
        sendAdmin(
            method: "POST",
            path: "/admin/super-agent/route",
            body: ["prompt": prompt, "confirm": false]
        ) { [weak self] status, data, _ in
            Task { @MainActor in
                guard let self else { return }
                self.superAgentBusy = false
                guard status == 200, let data,
                      let decoded = try? JSONDecoder().decode(SuperAgentRouteResponse.self, from: data),
                      let route = decoded.route else {
                    self.superAgentError = "Couldn’t route that command. Try again."
                    return
                }
                self.superAgentRoute = route
            }
        }
    }

    func confirmSuperAgentSend(targetSessionId: String?) {
        let prompt = superAgentPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty, !superAgentBusy else { return }
        superAgentBusy = true
        superAgentError = nil
        var payload: [String: Any] = ["prompt": prompt, "confirm": true]
        if let targetSessionId, !targetSessionId.isEmpty {
            payload["targetSessionId"] = targetSessionId
        }
        sendAdmin(
            method: "POST",
            path: "/admin/super-agent/route",
            body: payload
        ) { [weak self] status, data, _ in
            Task { @MainActor in
                guard let self else { return }
                self.superAgentBusy = false
                guard let data,
                      let decoded = try? JSONDecoder().decode(SuperAgentRouteResponse.self, from: data) else {
                    self.superAgentError = "Couldn’t deliver command."
                    return
                }
                if status == 200 && decoded.dispatched == true {
                    let targetName: String
                    if case .steer(let target, _, _) = decoded.route {
                        targetName = "\(target.label) · \(target.repoName)"
                    } else {
                        targetName = "agent"
                    }
                    self.superAgentRoute = nil
                    self.superAgentPrompt = ""
                    self.superAgentConfirmed = "Sent to \(targetName)"
                    self.refreshOverview()
                } else {
                    self.superAgentError = decoded.error ?? "Couldn’t deliver command."
                }
            }
        }
    }

    func confirmSuperAgentGate(ticket: SuperAgentPermissionCandidate, approve: Bool) {
        guard let matching = overview?.approvals.first(where: { $0.id == ticket.id }) else {
            superAgentError = "That approval is no longer pending."
            return
        }
        guard !superAgentBusy else { return }
        superAgentBusy = true
        superAgentError = nil
        var payload: [String: Any] = [
            "kind": matching.kind,
            "id": matching.rawId,
            "decision": approve ? "approve" : "deny",
        ]
        if let target = matching.targetSphere, !target.isEmpty {
            payload["targetSphere"] = target
        }
        if let digest = matching.operationDigest, !digest.isEmpty {
            payload["operationDigest"] = digest
        }
        sendAdmin(method: "POST", path: "/admin/approvals/resolve", body: payload) { [weak self] status, _, _ in
            Task { @MainActor in
                guard let self else { return }
                self.superAgentBusy = false
                if (200..<300).contains(status) {
                    self.superAgentRoute = nil
                    self.superAgentPrompt = ""
                    self.superAgentConfirmed = approve ? "Approved \(ticket.runtime)" : "Denied \(ticket.runtime)"
                    self.refreshOverview()
                } else {
                    self.superAgentError = "Couldn’t deliver decision to \(ticket.runtime)."
                }
            }
        }
    }

    func cancelSuperAgentCommand() {
        superAgentRoute = nil
        superAgentConfirmed = nil
        superAgentError = nil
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
            case "t3 code", "t3-code", "t3code", "t3 code (beta)":
                candidatePath = FileManager.default.fileExists(atPath: "/Applications/T3 Code.app")
                    ? "/Applications/T3 Code.app"
                    : "/Applications/T3 Code (Beta).app"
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
            case "t3-code", "t3code", "t3":
                candidatePath = FileManager.default.fileExists(atPath: "/Applications/T3 Code.app")
                    ? "/Applications/T3 Code.app"
                    : "/Applications/T3 Code (Beta).app"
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
        sendAdmin(method: "POST", path: "/admin/focus-agent", body: payload) { [weak self] code, data, error in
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
                if Self.isHTTPSuccess(code, error: error) {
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
            let busyKey = payload.alertKey
            guard busyApprovalIds.insert(busyKey).inserted else { return }
            hudController?.markPending(alertKey: payload.alertKey)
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
            remoteAdmin("POST", "/admin/approvals/resolve", body) { [weak self] code, _, error in
                guard let self else { return }
                self.busyApprovalIds.remove(busyKey)
                if Self.isHTTPSuccess(code, error: error) {
                    if Self.isRunningInsideAppBundle {
                        let center = UNUserNotificationCenter.current()
                        center.removeDeliveredNotifications(withIdentifiers: [payload.alertKey])
                        center.removePendingNotificationRequests(withIdentifiers: [payload.alertKey])
                        self.activeNotifiedKeys.remove(payload.alertKey)
                    }
                    self.hudController?.dismiss(alertKey: payload.alertKey)
                    self.seenRemoteAlertKeys.insert(payload.alertKey)
                    self.setActionFeedback(steeringNote != nil ? "Steering sent" : "Decision saved", tone: .accent, ttl: 4)
                } else {
                    self.seenRemoteAlertKeys.remove(payload.alertKey)
                    let message = "Could not apply decision (HTTP \(code))."
                    self.hudController?.restore(
                        item: self.recentRemoteAlertsByKey[payload.alertKey],
                        alertKey: payload.alertKey,
                        error: message
                    )
                    self.setActionFeedback(message, tone: .danger)
                }
                self.refreshOverview()
            }
        }
    }

    private func handleNotificationClick(payload: NotificationFocusPayload) {
        if let item = overview?.approvals.first(where: { $0.stableAlertKey == payload.alertKey })
            ?? recentRemoteAlertsByKey[payload.alertKey] {
            openAgentAndResolve(item, fromNotification: true)
            return
        }

        if !payload.rawId.isEmpty && (payload.isQuestion || payload.kind == "permission" || payload.kind == "attention") {
            let resolvePayload: [String: Any] = [
                "kind": payload.kind,
                "id": payload.rawId,
                "decision": payload.isQuestion ? "dismiss" : "passthrough",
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

    private func isAlertCurrentlyFocused(_ item: ApprovalEntry, focus: FrontmostFocusSnapshot?) -> Bool {
        AgentFocusMatcher.isAgentFocused(
            runtime: item.harness ?? item.agentLabel,
            project: item.project,
            cwd: item.cwd,
            terminalHostPid: item.terminal?.hostPid,
            terminalHostAppName: item.terminal?.hostAppName,
            termProgram: item.terminal?.termProgram,
            focus: focus
        )
    }

    private func dismissFocusedAlerts(using focus: FrontmostFocusSnapshot?) {
        guard let focus else { return }
        var keysToDismiss: [String] = []
        var itemsToPassthrough: [ApprovalEntry] = []
        if let hudItems = hudController?.items {
            for item in hudItems where isAlertCurrentlyFocused(item, focus: focus) {
                keysToDismiss.append(item.stableAlertKey)
                if item.isRemoteControl && !item.isQuestion {
                    itemsToPassthrough.append(item)
                }
            }
        }
        for key in activeNotifiedKeys {
            if let item = recentRemoteAlertsByKey[key], isAlertCurrentlyFocused(item, focus: focus) {
                if !keysToDismiss.contains(key) {
                    keysToDismiss.append(key)
                }
                if item.isRemoteControl && !item.isQuestion
                    && !itemsToPassthrough.contains(where: { $0.id == item.id }) {
                    itemsToPassthrough.append(item)
                }
            }
        }
        guard !keysToDismiss.isEmpty else { return }
        for key in keysToDismiss {
            hudController?.dismiss(alertKey: key)
            seenRemoteAlertKeys.insert(key)
        }
        // Release any blocking PermissionRequest hooks whose agent window the user just
        // focused so the native terminal prompt appears immediately instead of staying held.
        for item in itemsToPassthrough {
            resolveApproval(item, decision: "passthrough", openedAgent: true)
        }
        if Self.isRunningInsideAppBundle {
            let center = UNUserNotificationCenter.current()
            center.removeDeliveredNotifications(withIdentifiers: keysToDismiss)
            center.removePendingNotificationRequests(withIdentifiers: keysToDismiss)
            activeNotifiedKeys.subtract(keysToDismiss)
        }
    }

    private func syncAlertNotifications(for approvals: [ApprovalEntry]) {
        let remoteAlerts = approvals.filter { $0.isRemoteControl && !dismissedApprovalIds.contains($0.id) }
        var liveKeys = Set<String>()
        let now = Date()
        let currentFocus = DesktopAccessibilityEngine.captureFrontmostFocus(
            inspectTitle: desktopBridge.accessibilityTrusted && !desktopBridge.screenLocked
        )

        for item in remoteAlerts {
            let key = item.stableAlertKey
            liveKeys.insert(key)
            recentRemoteAlertsByKey[key] = item
        }

        hudController?.reconcile(liveKeys: liveKeys)
        dismissFocusedAlerts(using: currentFocus)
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
                if isInitialSeed {
                    if let created = item.createdDate, now.timeIntervalSince(created) > 120 {
                        seenRemoteAlertKeys.insert(key)
                        continue
                    } else if item.createdDate == nil {
                        seenRemoteAlertKeys.insert(key)
                        continue
                    }
                }
                // Suppress Mac HUD, sound, and Notification Center when the user is actively
                // looking right at this agent's window.
                if isAlertCurrentlyFocused(item, focus: currentFocus) {
                    seenRemoteAlertKeys.insert(key)
                    hudController?.dismiss(alertKey: key)
                    continue
                }

                if useHUD {
                    let alreadyShown = hudController?.items.contains(where: { $0.stableAlertKey == key }) == true
                    if !alreadyShown {
                        hudController?.present(item)
                        if !AlertHUDController.isRunningUnderXCTest {
                            NSSound(named: NSSound.Name("Pop"))?.play()
                        }
                    }
                    // When the floating Edith HUD is active, do NOT also submit a macOS
                    // Notification Center alert — for a background LSUIElement app macOS skips
                    // `willPresent` and would show a second duplicate system banner on top of the HUD.
                    seenRemoteAlertKeys.insert(key)
                    continue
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
                center.add(req) { [weak self] error in
                    Task { @MainActor in
                        self?.handleNotificationAddResult(key: key, presentedHUD: useHUD, error: error)
                    }
                }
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

    func handleNotificationAddResult(key: String, presentedHUD: Bool, error: Error?) {
        if error == nil {
            activeNotifiedKeys.insert(key)
            seenRemoteAlertKeys.insert(key)
        } else if presentedHUD {
            seenRemoteAlertKeys.insert(key)
        }
    }

    func syncNow() {
        guard let url = URL(string: "http://127.0.0.1:\(port)/sync") else { return }
        isBusy = true
        var req = URLRequest(url: url, timeoutInterval: 15.0)
        req.httpMethod = "POST"
        if let token = hubToken(), !token.isEmpty {
            req.setValue(token, forHTTPHeaderField: "X-Engram-Hub-Token")
        }
        URLSession.shared.dataTask(with: req) { [weak self] data, resp, error in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            Task { @MainActor in
                guard let self else { return }
                self.isBusy = false
                if Self.isHTTPSuccess(code, error: error),
                   let data,
                   let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    let sent = (obj["sent"] as? Int) ?? 0
                    let pending = (obj["walPending"] as? Int) ?? 0
                    let failed = (obj["walFailed"] as? Int) ?? (obj["failed"] as? Int) ?? 0
                    self.setActionFeedback(
                        "\(sent) sent · \(pending) pending · \(failed) failed",
                        tone: failed > 0 ? .warning : .accent,
                        ttl: 5
                    )
                } else {
                    self.setActionFeedback("Sync failed", tone: .danger)
                }
                self.refreshOverview(force: true)
            }
        }.resume()
    }

    func dismissFailedSync() {
        isBusy = true
        remoteAdmin("POST", "/admin/wal/dismiss-failed", [:]) { [weak self] code, data, error in
            guard let self else { return }
            self.isBusy = false
            if Self.isHTTPSuccess(code, error: error),
               let data,
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let dismissed = obj["dismissed"] as? Int {
                self.setActionFeedback(
                    "Dismissed \(dismissed) failed \(dismissed == 1 ? "event" : "events")",
                    tone: .accent,
                    ttl: 4
                )
            } else {
                self.setActionFeedback("Could not dismiss failed events", tone: .danger)
            }
            self.refreshOverview(force: true)
        }
    }

    func unlinkMac() {
        remoteAdmin("POST", "/admin/auth/unlink", [:]) { [weak self] code, _, error in
            guard let self else { return }
            if Self.isHTTPSuccess(code, error: error) {
                self.compiledRule = nil
                self.pendingScopeOverrides.removeAll()
                self.setActionFeedback("Mac unlinked", tone: .neutral, ttl: 4)
            } else {
                self.setActionFeedback("Could not unlink Mac (HTTP \(code))", tone: .danger)
            }
            self.refreshOverview()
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
        panel.prompt = "Choose folder"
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

    func launchQuickDelegate(ov: AdminOverview, viaKeyboard: Bool = false) {
        guard !isLaunchingHandoff else { return }
        let note = delegatePrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !note.isEmpty else { return }
        let targets = availableTargets(ov)
        guard let selectedTarget = targets.first(where: { $0.id == delegateTargetId }) ?? targets.first else {
            return
        }
        let folderPath = !delegateCwd.isEmpty ? delegateCwd : (availableFolders(ov).first?.path ?? "")
        let needsGrant = !isClearedForSphere(selectedTarget.spheres, taskSphere: delegateSphere) && selectedTarget.canManageScope
        if viaKeyboard && needsGrant {
            return
        }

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
        guard !isLaunchingHandoff else { return }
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
        guard !isLaunchingHandoff, let target else { return }
        isLaunchingHandoff = true
        busyTaskId = busyId
        lastMessage = "Preparing handoff to \(target.label)..."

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

        remoteAdmin("POST", "/admin/handoffs/launch", payload) { [weak self] code, data, error in
            guard let self else { return }
            self.isLaunchingHandoff = false
            self.busyTaskId = nil
            if Self.isHTTPSuccess(code, error: error),
               let data,
               let decoded = try? JSONDecoder().decode(HandoffLaunchResponse.self, from: data),
               decoded.ok {
                if decoded.status == "draining" {
                    self.setActionFeedback(decoded.message, tone: .accent, ttl: 5)
                    if clearQuickComposer {
                        self.delegatePrompt = ""
                        self.showDelegateComposer = false
                    }
                    self.refreshOverview()
                } else {
                    if !decoded.prompt.isEmpty {
                        self.copyToPasteboard(decoded.prompt)
                    }
                    self.setActionFeedback(decoded.message, tone: .accent, ttl: 5)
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
                self.setActionFeedback(err, tone: .danger)
            } else {
                self.setActionFeedback("Could not launch handoff (HTTP \(code))", tone: .danger)
            }
        }
    }

    func forceLaunchDrain(_ drainId: String) {
        guard busyDrainIds.insert(drainId).inserted else { return }
        guard !isLaunchingHandoff else {
            busyDrainIds.remove(drainId)
            return
        }
        isLaunchingHandoff = true
        lastMessage = "Launching next agent now..."
        remoteAdmin("POST", "/admin/handoffs/drain/force", ["drainId": drainId]) { [weak self] code, data, error in
            guard let self else { return }
            self.busyDrainIds.remove(drainId)
            self.isLaunchingHandoff = false
            if Self.isHTTPSuccess(code, error: error),
               let data,
               let decoded = try? JSONDecoder().decode(HandoffLaunchResponse.self, from: data),
               decoded.ok {
                self.seenLaunchedDrainIds.insert(drainId)
                if !decoded.prompt.isEmpty {
                    self.copyToPasteboard(decoded.prompt)
                }
                self.setActionFeedback(decoded.message, tone: .accent, ttl: 5)
                self.refreshOverview()
                if decoded.launchMethod != "clipboard_only" {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                        NSApp.keyWindow?.close()
                    }
                }
            } else {
                self.setActionFeedback("Could not force launch (HTTP \(code))", tone: .danger)
                self.refreshOverview()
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
            remoteActionError = nil
            refreshWrapStatus()
            refreshRemoteStatus()
            refreshIdeBridgeStatus()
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
                self.remotePollError = self.remoteFailure(err, data, fallback: "Couldn’t check your phone & devices (HTTP \(code)).")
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
                    if !AlertHUDController.isRunningUnderXCTest {
                        NSSound(named: NSSound.Name("Glass"))?.play()
                    }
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
        if message == "not_found" { return "Update Edith on this Mac to use this feature." }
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

    func refreshIdeBridgeStatus() {
        guard !isIdeBridgeBusy else { return }
        requestIdeBridge(install: false)
    }

    func installIdeBridge() {
        guard !isIdeBridgeBusy else { return }
        requestIdeBridge(install: true)
    }

    func setKeepAwakeEnabled(_ enabled: Bool) {
        powerKeepAwake.keepAwakeEnabled = enabled
    }

    func setAutoHandoffOnSleep(_ enabled: Bool) {
        autoHandoffOnSleep = enabled
        defaults.set(enabled, forKey: Self.autoHandoffKey)
    }

    func selectHandoffTarget(_ hostId: String) {
        selectedHandoffTargetId = hostId
        defaults.set(hostId, forKey: Self.handoffTargetKey)
    }

    private func clearSelectedHandoffTarget(disarmReason: String? = nil) {
        let wasArmed = autoHandoffOnSleep
        selectedHandoffTargetId = nil
        defaults.removeObject(forKey: Self.handoffTargetKey)
        if wasArmed {
            setAutoHandoffOnSleep(false)
            if let disarmReason {
                handoffStatusMessage = disarmReason
            }
        }
    }

    func refreshHandoffSettings() {
        handoffSettingsGeneration &+= 1
        let generation = handoffSettingsGeneration
        remoteAdmin("GET", "/admin/handoff/settings", nil) { [weak self] code, data, error in
            guard let self, generation == self.handoffSettingsGeneration else { return }
            if code == 404 {
                self.handoffSettingsUnavailable = true
                self.acceptIncomingHandoffs = false
                return
            }
            if code == 200, let data, let decoded = try? JSONDecoder().decode(HandoffSettingsResponse.self, from: data) {
                self.handoffSettingsUnavailable = false
                self.acceptIncomingHandoffs = decoded.acceptHandoffs
            } else if code != 0 && error == nil {
                self.handoffError = self.remoteFailure(
                    error,
                    data,
                    fallback: "Couldn’t load incoming handoff setting (HTTP \(code))."
                )
            }
        }
    }

    func setAcceptIncomingHandoffs(_ enabled: Bool) {
        guard !isUpdatingAcceptHandoffs else { return }
        handoffSettingsGeneration &+= 1
        let generation = handoffSettingsGeneration
        isUpdatingAcceptHandoffs = true
        handoffError = nil
        remoteAdmin("POST", "/admin/handoff/settings", ["acceptHandoffs": enabled]) { [weak self] code, data, error in
            guard let self, generation == self.handoffSettingsGeneration else { return }
            self.isUpdatingAcceptHandoffs = false
            if code == 404 {
                self.handoffSettingsUnavailable = true
                self.acceptIncomingHandoffs = false
                return
            }
            if code == 200, let data, let decoded = try? JSONDecoder().decode(HandoffSettingsResponse.self, from: data) {
                self.handoffSettingsUnavailable = false
                self.acceptIncomingHandoffs = decoded.acceptHandoffs
            } else if Self.isHTTPSuccess(code, error: error) {
                self.handoffSettingsUnavailable = false
                self.acceptIncomingHandoffs = enabled
            } else {
                self.handoffError = self.remoteFailure(
                    error,
                    data,
                    fallback: "Couldn’t update incoming handoff setting (HTTP \(code))."
                )
            }
        }
    }

    func refreshHandoffTargets() {
        handoffGeneration &+= 1
        let generation = handoffGeneration
        isLoadingHandoffTargets = true
        handoffError = nil
        remoteAdmin("GET", "/admin/handoff/targets", nil) { [weak self] code, data, error in
            guard let self, generation == self.handoffGeneration else { return }
            self.isLoadingHandoffTargets = false
            if code == 404 || code == 0 || error != nil {
                self.handoffHostTargets = []
                self.handoffUnavailable = true
                self.handoffError = nil
                self.clearSelectedHandoffTarget(
                    disarmReason: "Handoff targets unavailable. Sleep handoff was turned off."
                )
                return
            }
            if code == 200, let data, let decoded = try? HandoffTargetsResponse.decode(from: data) {
                self.handoffHostTargets = decoded.targets
                self.handoffUnavailable = decoded.targets.isEmpty
                if let err = decoded.error, !err.isEmpty {
                    self.handoffError = err
                } else {
                    self.handoffError = nil
                }
                if decoded.targets.isEmpty {
                    self.clearSelectedHandoffTarget(
                        disarmReason: "No verified handoff targets remain. Sleep handoff was turned off."
                    )
                    return
                }
                if let current = self.selectedHandoffTargetId {
                    if decoded.targets.contains(where: { $0.id == current }) {
                        return
                    }
                    // Selected target disappeared: disarm & clear instead of silently reassigning.
                    self.clearSelectedHandoffTarget(
                        disarmReason: "Selected handoff target disappeared. Sleep handoff was turned off."
                    )
                    return
                }
                if let first = decoded.targets.first?.id {
                    self.selectHandoffTarget(first)
                }
            } else {
                self.handoffUnavailable = false
                self.handoffError = self.remoteFailure(
                    error,
                    data,
                    fallback: "Couldn’t check handoff targets (HTTP \(code))."
                )
            }
        }
    }

    func dispatchActiveSessionsHandoff(
        timeout: TimeInterval? = nil,
        completion: (@MainActor (Bool) -> Void)? = nil
    ) {
        guard !isDispatchingHandoff else {
            completion?(false)
            return
        }
        guard let targetId = selectedHandoffTargetId,
              !targetId.isEmpty,
              handoffHostTargets.contains(where: { $0.id == targetId }) else {
            clearSelectedHandoffTarget(
                disarmReason: "Selected handoff target is unavailable. Sleep handoff was turned off."
            )
            handoffUnavailable = handoffHostTargets.isEmpty
            handoffError = "Choose an available handoff target before dispatching."
            completion?(false)
            return
        }
        let body: [String: Any] = ["targetHostId": targetId]
        isDispatchingHandoff = true
        handoffError = nil
        handoffStatusMessage = nil

        let handleReply: RemoteReply = { [weak self] code, data, error in
            guard let self else { return }
            self.isDispatchingHandoff = false
            if code == 404 {
                self.handoffUnavailable = true
                self.handoffError = nil
                completion?(false)
                return
            }
            if Self.isHTTPSuccess(code, error: error) {
                let decoded = data.flatMap { try? JSONDecoder().decode(HandoffDispatchResponse.self, from: $0) }
                if let err = decoded?.error, !err.isEmpty {
                    self.handoffError = err
                    completion?(false)
                    return
                }
                if let count = decoded?.resolvedDispatchedCount {
                    if count > 0 {
                        if let msg = decoded?.message, !msg.isEmpty {
                            self.handoffStatusMessage = msg
                        } else {
                            self.handoffStatusMessage = "Dispatched \(count) \(count == 1 ? "session" : "sessions") for handoff."
                        }
                        if let errs = decoded?.errors, !errs.isEmpty {
                            self.handoffError = errs.joined(separator: " ")
                        }
                        completion?(true)
                        return
                    }
                    // Never claim "Handoff dispatched" when dispatchedCount == 0.
                    self.handoffStatusMessage = nil
                    self.handoffError = decoded?.errors?.first
                        ?? decoded?.message
                        ?? "No eligible active sessions were dispatched."
                    completion?(false)
                    return
                }
                if let msg = decoded?.message, !msg.isEmpty {
                    self.handoffStatusMessage = msg
                    completion?(true)
                } else if decoded?.handoffId != nil {
                    self.handoffStatusMessage = "Handoff queued for target host."
                    completion?(true)
                } else {
                    self.handoffStatusMessage = nil
                    self.handoffError = "Edith on this Mac didn’t report how many sessions were handed off."
                    completion?(false)
                }
                return
            }
            if code == 0 || error != nil {
                self.handoffError = "Update Edith or connect another computer to enable handoff."
            } else {
                self.handoffError = self.remoteFailure(
                    error,
                    data,
                    fallback: "Couldn’t dispatch handoff (HTTP \(code))."
                )
            }
            completion?(false)
        }

        if let timeout, injectedRemoteAdmin == nil {
            sendAdmin(method: "POST", path: "/admin/handoff/dispatch", body: body, timeout: timeout) { code, data, error in
                Task { @MainActor in handleReply(code, data, error) }
            }
        } else {
            remoteAdmin("POST", "/admin/handoff/dispatch", body, handleReply)
        }
    }

    func handleSystemWillSleep() {
        guard autoHandoffOnSleep,
              let targetId = selectedHandoffTargetId,
              !targetId.isEmpty,
              handoffHostTargets.contains(where: { $0.id == targetId }),
              let count = overview?.activeSessions.count,
              count > 0 else {
            return
        }
        // Bounded 3s timeout; async URLSession never blocks macOS sleep.
        dispatchActiveSessionsHandoff(timeout: Self.sleepHandoffTimeout)
    }

    func checkForUpdates() {
        updateChecker.checkForUpdates()
    }

    func openVerifiedUpdateURL(_ url: URL) {
        guard AppUpdateChecker.validateHTTPSURL(url.absoluteString) != nil else { return }
        NSWorkspace.shared.open(url)
    }

    private func requestIdeBridge(install: Bool) {
        ideBridgeGeneration += 1
        let generation = ideBridgeGeneration
        isIdeBridgeBusy = install
        ideBridgeError = nil
        ideBridgeUnavailable = false
        let method = install ? "POST" : "GET"
        let path = install ? "/admin/ide-bridge/install" : "/admin/ide-bridge/status"
        let body: [String: Any]? = install ? [:] : nil
        remoteAdmin(method, path, body) { [weak self] code, data, error in
            guard let self, generation == self.ideBridgeGeneration else { return }
            self.isIdeBridgeBusy = false
            if code == 404 {
                self.ideBridgeUnavailable = true
                self.ideBridgeError = nil
                return
            }
            if code == 200, let data, let status = try? JSONDecoder().decode(IdeBridgeStatus.self, from: data) {
                self.ideBridgeStatus = status
                self.ideBridgeUnavailable = false
                if let err = status.error, !err.isEmpty {
                    self.ideBridgeError = err
                } else {
                    self.ideBridgeError = nil
                }
            } else if error != nil || code == 0 {
                self.ideBridgeError = "Edith on this Mac is offline. Start Edith and retry."
            } else {
                self.ideBridgeError = self.remoteFailure(
                    error,
                    data,
                    fallback: install
                        ? "Couldn’t install IDE bridge (HTTP \(code))."
                        : "Couldn’t check IDE bridge status (HTTP \(code))."
                )
            }
        }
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
            wrapError = "Couldn’t check phone control settings."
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
                self.wrapError = self.remoteFailure(error, data, fallback: "Couldn’t check phone control settings (HTTP \(code)).")
            }
            if self.wrapError != nil { self.wrapRetryTarget = target }
        }
    }

    func retryRemoteAction() {
        guard let action = remoteActionError?.action else {
            refreshRemoteStatus()
            return
        }
        switch action {
        case .pair:
            startRemotePairing()
        case .cancel:
            cancelRemotePairing()
        case .revoke(let id):
            revokeRemoteDevice(id)
        }
    }

    func startRemotePairing() {
        guard !isRemoteBusy else { return }
        isRemoteBusy = true
        remoteError = nil
        remoteActionError = nil
        remoteAdmin("POST", "/admin/remote/pair", [:]) { [weak self] code, data, err in
            guard let self else { return }
            self.isRemoteBusy = false
            if let err {
                self.remoteError = err.localizedDescription
                self.remoteActionError = RemoteActionError(
                    action: .pair,
                    title: "Couldn’t start pairing",
                    message: err.localizedDescription
                )
                return
            }
            if Self.isHTTPSuccess(code, error: err) {
                if let data,
                   let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                   let pairingCode = obj["pairingCode"] as? String {
                    self.copyToPasteboard(pairingCode)
                    self.lastMessage = "Pairing code copied"
                }
                self.refreshRemoteStatus()
            } else {
                let message = self.remoteFailure(err, data, fallback: "Could not create pairing offer (HTTP \(code)).")
                self.remoteError = message
                self.remoteActionError = RemoteActionError(
                    action: .pair,
                    title: "Couldn’t start pairing",
                    message: message
                )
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
        remoteActionError = nil
        remoteAdmin("POST", "/admin/remote/confirm", ["capsMask": Int(mask)]) { [weak self] code, data, err in
            guard let self else { return }
            self.isRemoteBusy = false
            let sameDraft = draft.offerID == offerID && draft.deviceID == device.id
            if code == 200, let data,
               let response = try? JSONDecoder().decode(RemoteConfirmResponse.self, from: data), response.ok {
                self.remoteSyncNotice = response.syncNotice
                if self.remoteSyncNotice == nil, mask != RemoteCapabilities.baseline, response.capsMask == nil {
                    self.remoteSyncNotice = "Paired on this Mac · Extra permissions Unverified."
                }
                self.lastMessage = self.remoteSyncNotice ?? "Device paired — connecting your phone"
                if sameDraft { self.clearPendingPair() }
                self.refreshRemoteStatus()
            } else {
                let message = self.remoteFailure(err, data, fallback: "Couldn’t confirm device (HTTP \(code)).")
                if sameDraft && code != 409 {
                    draft.submitting = false
                    draft.error = message
                } else {
                    self.remoteError = message
                    self.remoteActionError = RemoteActionError(
                        action: .pair,
                        title: "Couldn’t confirm pairing",
                        message: message
                    )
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
        remoteActionError = nil
        remoteAdmin("POST", "/admin/remote/cancel", [:]) { [weak self] code, data, error in
            guard let self else { return }
            self.isRemoteBusy = false
            if self.remoteStatus?.activeOffer?.offerId == offerID {
                self.clearPendingPair()
            } else {
                self.hudController?.setPendingPairBusy(false)
            }
            if !Self.isHTTPSuccess(code, error: error) {
                let message = self.remoteFailure(error, data, fallback: "Couldn’t cancel pairing (HTTP \(code)).")
                self.remoteError = message
                self.remoteActionError = RemoteActionError(
                    action: .cancel,
                    title: "Couldn’t cancel pairing",
                    message: message
                )
            }
            self.refreshRemoteStatus()
        }
    }

    func revokeRemoteDevice(_ id: String) {
        guard !remoteCapsStore.isSaving(deviceId: id), revokingDeviceIds.insert(id).inserted else { return }
        remoteError = nil
        remoteActionError = nil
        remoteAdmin("POST", "/admin/remote/revoke", ["deviceId": id]) { [weak self] code, data, err in
            guard let self else { return }
            self.revokingDeviceIds.remove(id)
            if Self.isHTTPSuccess(code, error: err) {
                self.setActionFeedback("Device revoked", tone: .neutral, ttl: 4)
                self.remoteStatus?.devices.removeAll { $0.id == id }
                self.refreshRemoteStatus()
            } else {
                let message = self.remoteFailure(err, data, fallback: "Couldn’t revoke device (HTTP \(code)).")
                self.remoteError = message
                self.remoteActionError = RemoteActionError(
                    action: .revoke(deviceId: id),
                    title: "Couldn’t revoke device",
                    message: message
                )
            }
        }
    }

    func shutdownForQuit() {
        powerKeepAwake.releaseForShutdown()
        desktopBridge.stop()
        pollTimer?.invalidate()
        remotePollTimer?.invalidate()
        if spawnedDaemon, let proc = daemonProcess, proc.isRunning {
            proc.terminate()
        }
        NSApplication.shared.terminate(nil)
    }
}

struct MenuBarPopoverView: View {
    struct PresentationConfig {
        var expandedId: String? = nil
        var showOtherTools: Bool = false
        var showMemoryReview: Bool = false
        var showAllAgentUsage: Bool = false
        var showAllLocalAgents: Bool = false
        var unscrolled: Bool = false
        var appearanceOverride: ColorScheme? = nil
        var notificationStyleOverride: String? = nil
    }

    @ObservedObject var controller: DaemonController
    @AppStorage("edith.appearance") private var appearanceRaw: String = AppAppearance.system.rawValue
    @AppStorage("edith.notificationStyle") private var notificationStyle: String = "hud"
    @Environment(\.edithRenderContext) private var renderContext
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.displayScale) private var scale
    @State private var expandedId: String?
    @State private var showOtherTools: Bool = false
    @State private var showMemoryReview: Bool = false
    @State private var showAllAgentUsage: Bool = false
    @State private var showAllLocalAgents: Bool = false
    @State private var showSignInAdvanced: Bool = false
    @State private var confirmDiscardFailedSync: Bool = false
    private let unscrolled: Bool
    private let appearanceOverride: ColorScheme?
    private let notificationStyleOverride: String?

    init(controller: DaemonController, presentation: PresentationConfig = PresentationConfig()) {
        self.controller = controller
        self._expandedId = State(initialValue: presentation.expandedId)
        self._showOtherTools = State(initialValue: presentation.showOtherTools)
        self._showMemoryReview = State(initialValue: presentation.showMemoryReview)
        self._showAllAgentUsage = State(initialValue: presentation.showAllAgentUsage)
        self._showAllLocalAgents = State(initialValue: presentation.showAllLocalAgents)
        self.unscrolled = presentation.unscrolled
        self.appearanceOverride = presentation.appearanceOverride
        self.notificationStyleOverride = presentation.notificationStyleOverride
    }

    private var appearance: AppAppearance {
        AppAppearance(rawValue: appearanceRaw) ?? .system
    }

    private var activeNotificationStyle: String {
        notificationStyleOverride ?? notificationStyle
    }

    private var effectiveColorScheme: ColorScheme? {
        renderContext.appearance ?? appearanceOverride ?? appearance.colorScheme
    }

    private var effectiveNSAppearance: NSAppearance? {
        if let scheme = renderContext.appearance ?? appearanceOverride {
            return scheme == .dark ? NSAppearance(named: .darkAqua) : NSAppearance(named: .aqua)
        }
        return appearance.nsAppearance
    }

    private var statusTone: EdithPill.Tone {
        if controller.hubBootPhase.isActive { return .accent }
        guard let ov = controller.overview, ov.ok else { return .warning }
        if ov.cloudSyncing { return .accent }
        return ov.daemon.walFailed > 0 ? .warning : .success
    }

    private var statusLabel: String {
        if controller.hubBootPhase.isActive { return "Starting" }
        guard let ov = controller.overview, ov.ok else { return "Offline" }
        if ov.cloudSyncing { return "Syncing" }
        return ov.daemon.walFailed > 0 ? "Sync warning" : "Online"
    }

    private var workspaceTitle: String {
        if let name = controller.overview?.workspace?.name, !name.isEmpty {
            return name
        }
        return "Edith"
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
                .padding(.horizontal, EdithTokens.Space.lg)
                .padding(.top, EdithTokens.Space.lg)
                .padding(.bottom, EdithTokens.Space.md)
                .fixedSize(horizontal: false, vertical: true)

            EdithHairline()

            if unscrolled {
                popoverSections
                    .padding(EdithTokens.Space.lg)
            } else if renderContext.frozen {
                Color.clear
                    .frame(width: EdithTokens.Size.popover)
                    .frame(maxHeight: .infinity)
                    .overlay(alignment: .topLeading) {
                        popoverSections
                            .padding(EdithTokens.Space.lg)
                            .frame(width: EdithTokens.Size.popover, alignment: .topLeading)
                    }
                    .clipped()
            } else {
                ScrollView(.vertical, showsIndicators: true) {
                    popoverSections
                        .padding(EdithTokens.Space.lg)
                }
                .frame(height: 490)
                .clipped()
            }

            EdithHairline()

            footerSection
                .padding(.horizontal, EdithTokens.Space.lg)
                .padding(.vertical, EdithTokens.Space.md)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(width: EdithTokens.Size.popover)
        .background(EdithBrand.canvas)
        .background {
            if !renderContext.frozen {
                WindowAppearanceSync(appearance: effectiveNSAppearance)
            }
        }
        .foregroundStyle(EdithBrand.ink)
        .preferredColorScheme(effectiveColorScheme)
        .onChange(of: appearanceRaw) { _, raw in
            let next = AppAppearance(rawValue: raw) ?? .system
            controller.applyAppearance(next)
        }
    }

    @ViewBuilder
    private var popoverSections: some View {
        VStack(alignment: .leading, spacing: EdithTokens.Space.lg) {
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
                if !ov.activeSessions.isEmpty || !remoteItems.isEmpty {
                    let workingCount = ov.activeSessions.filter {
                        $0.liveActivity?.isWorking == true || $0.presenceState(now: renderContext.currentDate) == .working
                    }.count
                    let waitingCount = remoteItems.count + ov.activeSessions.filter {
                        let st = $0.presenceState(now: renderContext.currentDate)
                        return st == .waiting || st == .blocked
                    }.count
                    SuperAgentCommandCard(
                        prompt: $controller.superAgentPrompt,
                        isLoading: controller.superAgentBusy,
                        route: controller.superAgentRoute,
                        confirmedMessage: controller.superAgentConfirmed,
                        errorMessage: controller.superAgentError,
                        workingCount: workingCount,
                        waitingCount: waitingCount,
                        onSubmit: { controller.submitSuperAgentCommand() },
                        onConfirmSend: { targetId in controller.confirmSuperAgentSend(targetSessionId: targetId) },
                        onConfirmGate: { ticket, approve in controller.confirmSuperAgentGate(ticket: ticket, approve: approve) },
                        onCancel: { controller.cancelSuperAgentCommand() }
                    )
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
            } else {
                offlineSection
            }
        }
    }

    private var headerSection: some View {
        let hairline = 1 / max(1, scale)
        let anyConnected = controller.remoteStatus?.devices.contains(where: { $0.connected }) == true

        return VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
            HStack(spacing: EdithTokens.Space.sm) {
                ZStack {
                    RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous)
                        .fill(EdithBrand.brandPlate)
                        .overlay(
                            RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous)
                                .strokeBorder(EdithBrand.brandPlateBorder, lineWidth: hairline)
                        )
                    EdithMarkShape()
                        .fill(EdithBrand.brandPlateInk, style: FillStyle(eoFill: true))
                        .frame(width: 19, height: 19)
                }
                .frame(width: EdithTokens.Size.control, height: EdithTokens.Size.control)

                Text(workspaceTitle)
                    .font(EdithTokens.Typography.title)
                    .foregroundStyle(EdithBrand.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: EdithTokens.Space.xs) {
                    Button {
                        let anim = EdithTokens.Motion.resolve(
                            EdithTokens.Motion.transition,
                            reduceMotion: reduceMotion,
                            context: renderContext,
                            pointerOnly: true
                        )
                        withAnimation(anim) {
                            controller.toggleRemotePairingCard()
                        }
                    } label: {
                        Image(systemName: "iphone.radiowaves.left.and.right")
                            .font(.system(size: 13, weight: .medium))
                    }
                    .buttonStyle(EdithIconButtonStyle(active: controller.showRemotePairingCard || anyConnected))
                    .help("Connect your phone or browser")
                    .accessibilityLabel("Connect your phone or browser")

                    Button {
                        notificationStyle = activeNotificationStyle == "hud" ? "system" : "hud"
                    } label: {
                        Image(systemName: activeNotificationStyle == "hud" ? "macwindow.badge.plus" : "bell")
                            .font(.system(size: 13, weight: .medium))
                    }
                    .buttonStyle(EdithIconButtonStyle())
                    .help(
                        activeNotificationStyle == "hud"
                            ? "Floating HUD and Notification Center. Switch to banners."
                            : "Banners. Switch to floating HUD."
                    )
                    .accessibilityLabel(
                        activeNotificationStyle == "hud"
                            ? "Switch to banners"
                            : "Switch to floating HUD"
                    )

                    Button {
                        appearanceRaw = appearance.next.rawValue
                    } label: {
                        Image(systemName: appearance.symbolName)
                            .font(.system(size: 13, weight: .medium))
                    }
                    .buttonStyle(EdithIconButtonStyle())
                    .help(appearance.helpText)
                    .accessibilityLabel(appearance.helpText)
                }
            }

            HStack(spacing: EdithTokens.Space.sm) {
                if let failedCount = controller.overview?.daemon.walFailed, failedCount > 0 {
                    Button {
                        controller.syncNow()
                    } label: {
                        EdithPill(statusLabel, tone: statusTone, shape: .capsule, showDot: true)
                    }
                    .buttonStyle(.plain)
                    .disabled(controller.isBusy)
                    .help("Retry syncing \(failedCount) failed \(failedCount == 1 ? "event" : "events")")
                    .accessibilityLabel("Sync warning: \(failedCount) failed \(failedCount == 1 ? "event" : "events"). Retry sync.")
                } else {
                    EdithPill(statusLabel, tone: statusTone, shape: .capsule, showDot: true)
                }
                Text(Self.formatHeaderSubtitle(lastMessage: controller.lastMessage, workspaceTitle: workspaceTitle))
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            if let failedCount = controller.overview?.daemon.walFailed, failedCount > 0 {
                syncIssueBanner(failedCount)
            }

            updateStatusBanner

            if let feedback = controller.actionFeedback {
                let noticeTone: EdithNotice<EmptyView>.Tone = {
                    switch feedback.tone {
                    case .neutral: return .neutral
                    case .accent: return .accent
                    case .warning: return .warning
                    case .danger: return .danger
                    }
                }()
                EdithNotice(
                    tone: noticeTone,
                    title: feedback.message,
                    onDismiss: { controller.dismissActionFeedback() }
                )
            }
        }
    }

    private var remotePairingCard: some View {
        let status = controller.remoteStatus
        let devices = status?.devices ?? []
        let connectedCount = devices.filter { $0.connected }.count
        let showingFlow = status?.pendingDevice != nil || status?.activeOffer != nil
        let hairline = 1 / max(1, scale)

        return EdithCard(fill: .surface, tone: .neutral, padding: EdithTokens.Space.md, spacing: EdithTokens.Space.md) {
            EdithSectionHeader("Phone & devices", systemImage: "iphone") {
                HStack(spacing: EdithTokens.Space.xs) {
                    if connectedCount > 0 {
                        EdithPill("\(connectedCount) connected", tone: .success, shape: .capsule, showDot: true, numeric: true)
                    }
                    if !devices.isEmpty && !showingFlow {
                        Button {
                            controller.startRemotePairing()
                        } label: {
                            HStack(spacing: EdithTokens.Space.xs) {
                                if !controller.isRemoteBusy {
                                    Image(systemName: "plus")
                                        .font(.system(size: 10, weight: .semibold))
                                        .accessibilityHidden(true)
                                }
                                Text(controller.isRemoteBusy ? "Pairing…" : "Add")
                                    .lineLimit(1)
                            }
                        }
                        .buttonStyle(EdithSecondaryButtonStyle(size: .compact, isLoading: controller.isRemoteBusy, loadingVariant: .dots))
                        .fixedSize(horizontal: true, vertical: false)
                        .disabled(controller.isRemoteBusy || (status?.hasCredentials == false))
                        .help("Connect your phone or browser")
                        .accessibilityLabel(controller.isRemoteBusy ? "Connecting device" : "Connect device")
                    }
                    Button {
                        let anim = EdithTokens.Motion.resolve(
                            EdithTokens.Motion.transition,
                            reduceMotion: reduceMotion,
                            context: renderContext,
                            pointerOnly: true
                        )
                        withAnimation(anim) {
                            controller.toggleRemotePairingCard()
                        }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .buttonStyle(EdithIconButtonStyle(size: EdithTokens.Size.compactControl, radius: EdithTokens.Radius.chip, quiet: true))
                    .help("Close phone & devices")
                    .accessibilityLabel("Close phone & devices")
                }
            }

            if let notice = controller.remoteSyncNotice {
                EdithNotice(
                    tone: .warning,
                    title: notice,
                    onDismiss: { controller.remoteSyncNotice = nil }
                )
            }

            if let pending = status?.pendingDevice {
                EdithCard(fill: .raised, tone: .accent, padding: EdithTokens.Space.md, spacing: EdithTokens.Space.sm) {
                    VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                        Text("\(pending.label) wants to connect")
                            .font(EdithTokens.Typography.section)
                            .foregroundStyle(EdithBrand.ink)
                            .fixedSize(horizontal: false, vertical: true)
                            .help(pending.label)
                        Text("Confirm to let this device view and approve requests.")
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    PendingPairControls(permissions: controller.pendingPairPermissions, isDisabled: controller.isRemoteBusy)

                    HStack(spacing: EdithTokens.Space.sm) {
                        Button(controller.isRemoteBusy ? "Confirming…" : "Confirm pairing") {
                            controller.confirmRemotePairing()
                        }
                        .buttonStyle(EdithPrimaryButtonStyle(fullWidth: true, isLoading: controller.isRemoteBusy, loadingVariant: .drive))
                        .disabled(controller.isRemoteBusy)

                        Button("Cancel") {
                            controller.cancelRemotePairing()
                        }
                        .buttonStyle(EdithSecondaryButtonStyle())
                        .disabled(controller.isRemoteBusy)
                    }
                }
            } else if let offer = status?.activeOffer {
                EdithCard(fill: .raised, tone: .neutral, padding: EdithTokens.Space.md, spacing: EdithTokens.Space.sm) {
                    Text("Scan or enter this code.")
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)

                    HStack {
                        Spacer()
                        PairingQRCodeView(payload: offer.pairingCode)
                        Spacer()
                    }
                    .padding(.vertical, EdithTokens.Space.xxs)

                    HStack(spacing: EdithTokens.Space.sm) {
                        Text(offer.pairingCode)
                            .font(EdithTokens.Typography.codeMedium)
                            .foregroundStyle(EdithBrand.ink)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: EdithTokens.Space.xs)
                        Button("Copy") {
                            controller.copyToPasteboard(offer.pairingCode)
                            controller.lastMessage = "Pairing code copied"
                        }
                        .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                    }
                    .padding(EdithTokens.Space.sm)
                    .background(EdithBrand.surface, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                            .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                    )

                    HStack(spacing: EdithTokens.Space.sm) {
                        Text("Waiting for a device…")
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.muted)
                        Spacer()
                        Button("Cancel") {
                            controller.cancelRemotePairing()
                        }
                        .buttonStyle(EdithQuietButtonStyle(size: .compact))
                        .disabled(controller.isRemoteBusy)
                        Button("Open Web") {
                            controller.openConsole(hash: "remote")
                        }
                        .buttonStyle(EdithQuietButtonStyle(size: .compact, active: true))
                    }
                }
            } else if status == nil && controller.remotePollError == nil && controller.remoteError == nil {
                HStack(spacing: EdithTokens.Space.sm) {
                    EdithPixelLoader(variant: .dots, size: EdithTokens.Size.loader, label: "Checking your phone and devices")
                    Text("Checking your phone & devices…")
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)
                }
                .padding(.vertical, EdithTokens.Space.xs)
            } else if devices.isEmpty {
                EdithEmptyState(
                    systemImage: "iphone.and.arrow.forward",
                    title: "No connected devices yet",
                    description: "Connect your phone or browser to review approvals from anywhere."
                ) {
                    Button {
                        controller.startRemotePairing()
                    } label: {
                        HStack(spacing: EdithTokens.Space.xs) {
                            if !controller.isRemoteBusy {
                                Image(systemName: "qrcode")
                                    .font(.system(size: 12, weight: .medium))
                            }
                            Text(controller.isRemoteBusy ? "Preparing QR…" : "Show QR code")
                                .lineLimit(1)
                        }
                    }
                    .buttonStyle(EdithPrimaryButtonStyle(fullWidth: true, isLoading: controller.isRemoteBusy, loadingVariant: .dots))
                    .disabled(controller.isRemoteBusy || (status?.hasCredentials == false))
                }
            }

            if !devices.isEmpty {
                VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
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
                }
            }

            if let actionErr = controller.remoteActionError {
                EdithNotice(tone: .warning, title: actionErr.title, message: actionErr.message) {
                    HStack {
                        Spacer()
                        Button("Retry") {
                            controller.retryRemoteAction()
                        }
                        .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                    }
                }
            } else if let pollErr = controller.remotePollError, !pollErr.isEmpty {
                EdithNotice(tone: .warning, title: "Couldn’t refresh devices", message: pollErr) {
                    HStack {
                        Spacer()
                        Button("Retry") {
                            controller.refreshRemoteStatus()
                        }
                        .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                    }
                }
            }

            RemoteWrapCard(
                status: controller.remoteWrapStatus,
                isBusy: controller.isWrapBusy,
                error: controller.wrapError,
                onToggle: controller.toggleAutoWrap,
                onRetry: controller.retryWrap
            )

            RemoteIdeBridgeCard(
                status: controller.ideBridgeStatus,
                isBusy: controller.isIdeBridgeBusy,
                unavailable: controller.ideBridgeUnavailable,
                error: controller.ideBridgeError,
                onInstall: controller.installIdeBridge,
                onRetry: controller.refreshIdeBridgeStatus
            )

            RemoteDesktopBridgeCard(
                enabled: controller.desktopBridge.enabled,
                accessibilityTrusted: controller.desktopBridge.accessibilityTrusted,
                screenLocked: controller.desktopBridge.screenLocked,
                detectedAppLabels: controller.desktopBridge.detectedApps.map(\.label),
                error: controller.desktopBridge.lastError,
                onToggle: { controller.desktopBridge.setEnabled($0) },
                onGrantAccess: { controller.desktopBridge.requestAccessibilityAccess() },
                onCheckAgain: { controller.desktopBridge.checkPermissionsAgain() }
            )

            RemotePowerAndHandoffCard(
                keepAwakeEnabled: controller.powerKeepAwake.keepAwakeEnabled,
                keepAwakeStatusText: controller.powerKeepAwake.statusText,
                keepAwakeError: controller.powerKeepAwake.lastError,
                activeSessionCount: controller.overview?.activeSessions.count ?? 0,
                autoHandoffOnSleep: controller.autoHandoffOnSleep,
                targets: controller.handoffHostTargets,
                selectedTargetId: controller.selectedHandoffTargetId,
                isLoadingTargets: controller.isLoadingHandoffTargets,
                isDispatching: controller.isDispatchingHandoff,
                handoffUnavailable: controller.handoffUnavailable,
                handoffStatusMessage: controller.handoffStatusMessage,
                handoffError: controller.handoffError,
                acceptIncomingHandoffs: controller.acceptIncomingHandoffs,
                isUpdatingAcceptHandoffs: controller.isUpdatingAcceptHandoffs,
                handoffSettingsUnavailable: controller.handoffSettingsUnavailable,
                onToggleKeepAwake: controller.setKeepAwakeEnabled,
                onToggleAutoHandoff: controller.setAutoHandoffOnSleep,
                onSelectTarget: controller.selectHandoffTarget,
                onDispatchNow: { controller.dispatchActiveSessionsHandoff() },
                onRetryTargets: {
                    controller.refreshHandoffTargets()
                    controller.refreshHandoffSettings()
                },
                onToggleAcceptIncomingHandoffs: controller.setAcceptIncomingHandoffs
            )
            .onAppear {
                if !renderContext.frozen {
                    controller.refreshHandoffTargets()
                    controller.refreshHandoffSettings()
                }
            }

            HStack(spacing: EdithTokens.Space.sm) {
                Text("Edith v\(controller.updateChecker.currentShortVersion) (\(controller.updateChecker.currentBuildVersion))")
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)

                Button(controller.updateChecker.isChecking ? "Checking…" : "Check for Updates…") {
                    controller.checkForUpdates()
                }
                .buttonStyle(EdithQuietButtonStyle(size: .compact, isLoading: controller.updateChecker.isChecking, loadingVariant: .dots))
                .disabled(controller.updateChecker.isChecking)
            }
        }
    }

    @ViewBuilder
    private var updateStatusBanner: some View {
        switch controller.updateChecker.state {
        case .idle:
            EmptyView()
        case .checking:
            EdithNotice(tone: .neutral, title: "Checking for updates…")
        case .upToDate(let current):
            EdithNotice(
                tone: .accent,
                title: "Edith \(current) is up to date.",
                onDismiss: { controller.updateChecker.dismissNotice() }
            )
        case .updateAvailable(let release):
            EdithNotice(
                tone: .accent,
                title: "Edith \(release.shortVersion) available",
                message: release.sha256 != nil ? "SHA-256 digest published · HTTPS download" : "HTTPS download · opens in browser",
                onDismiss: { controller.updateChecker.dismissNotice() }
            ) {
                HStack(spacing: EdithTokens.Space.sm) {
                    if let notesURL = release.releaseNotesURL {
                        Button("Release notes") {
                            controller.openVerifiedUpdateURL(notesURL)
                        }
                        .buttonStyle(EdithQuietButtonStyle(size: .compact))
                    }
                    Spacer()
                    Button("Download") {
                        controller.openVerifiedUpdateURL(release.downloadURL)
                    }
                    .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                }
            }
        case .failed(let message):
            EdithNotice(
                tone: .warning,
                title: "Update check failed",
                message: message,
                onDismiss: { controller.updateChecker.dismissNotice() }
            ) {
                HStack {
                    Spacer()
                    Button("Retry") {
                        controller.checkForUpdates()
                    }
                    .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                }
            }
        }
    }

    private func linkMacCard(_ ov: AdminOverview) -> some View {
        let hairline = 1 / max(1, scale)
        return EdithCard(fill: .surface, tone: .accent, padding: EdithTokens.Space.md, spacing: EdithTokens.Space.sm) {
            if let flow = ov.deviceAuth, flow.status == "pending" {
                HStack(alignment: .center, spacing: EdithTokens.Space.sm) {
                    Text("Approve this Mac in your browser.")
                        .font(EdithTokens.Typography.section)
                        .foregroundStyle(EdithBrand.ink)
                    Spacer()
                    if controller.isBusy {
                        EdithPixelLoader(variant: .dots, size: EdithTokens.Size.loader, label: "Checking approval")
                    } else {
                        EdithPill("Waiting", tone: .warning, shape: .capsule, systemImage: "clock")
                    }
                }

                HStack(spacing: EdithTokens.Space.sm) {
                    Text(flow.userCode)
                        .font(.system(size: 16, weight: .bold, design: .monospaced))
                        .foregroundStyle(EdithBrand.accent)
                        .textSelection(.enabled)
                    Spacer()
                    Button("Open Browser") {
                        controller.openExternalURL(flow.verificationUriComplete)
                    }
                    .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                }
            } else {
                Text("Sign in to Edith")
                    .font(EdithTokens.Typography.section)
                    .foregroundStyle(EdithBrand.ink)
                Text("\(detectedAgents.count) AI \(detectedAgents.count == 1 ? "app" : "apps") detected. Sign in to connect them.")
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                    .fixedSize(horizontal: false, vertical: true)

                Button {
                    if let host = controller.signInHost {
                        controller.startDeviceSignIn(host: host, connectAll: true)
                    }
                } label: {
                    Text(controller.isBusy ? "Starting sign-in…" : "Sign in to Edith")
                        .lineLimit(1)
                }
                .buttonStyle(EdithPrimaryButtonStyle(fullWidth: true, isLoading: controller.isBusy, loadingVariant: .dots))
                .disabled(controller.isBusy || controller.signInHost == nil)

                DisclosureGroup("Advanced", isExpanded: $showSignInAdvanced) {
                    VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
                        HStack(spacing: EdithTokens.Space.xxs) {
                            HostPill(title: "Edith Cloud", selected: controller.selectedHostPreset == .cloud) {
                                controller.selectedHostPreset = .cloud
                            }
                            HostPill(title: "Local dev", selected: controller.selectedHostPreset == .local) {
                                controller.selectedHostPreset = .local
                            }
                            HostPill(title: "Custom", selected: controller.selectedHostPreset == .custom) {
                                controller.selectedHostPreset = .custom
                            }
                        }
                        .padding(3)
                        .background(EdithBrand.sunken, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous)
                                .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                        )
                        .disabled(controller.isBusy)

                        if controller.selectedHostPreset == .custom {
                            VStack(alignment: .leading, spacing: EdithTokens.Space.xs) {
                                EdithTextField(placeholder: "https://your-server.example.com", text: $controller.customHost)
                                    .accessibilityLabel("Custom server URL")
                                    .autocorrectionDisabled()
                                    .disabled(controller.isBusy)

                                Text("Use an HTTPS address, or http://localhost for local development.")
                                    .font(EdithTokens.Typography.metadata)
                                    .foregroundStyle(EdithBrand.muted)
                                    .fixedSize(horizontal: false, vertical: true)

                                if !controller.customHost.isEmpty && controller.signInHost == nil {
                                    Text("Enter a clean server address without a path or credentials.")
                                        .font(EdithTokens.Typography.metadata)
                                        .foregroundStyle(EdithBrand.danger)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                    }
                    .padding(.top, EdithTokens.Space.xs)
                }
                .font(EdithTokens.Typography.metadata)
                .foregroundStyle(EdithBrand.muted)
            }
        }
    }

    private func approvalsSection(_ approvals: [ApprovalEntry]) -> some View {
        let hasPermission = approvals.contains { $0.isPermission }
        let hasQuestion = approvals.contains { $0.isQuestion }
        let sectionTone = (hasQuestion && !hasPermission) ? EdithBrand.accent : EdithBrand.warning
        let headerTitle = if hasPermission && hasQuestion {
            "Needs attention"
        } else if hasPermission {
            "Needs approval"
        } else if hasQuestion {
            "Needs your input"
        } else {
            "Needs approval"
        }
        return VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
            EdithSectionHeader(
                headerTitle,
                systemImage: hasPermission ? "exclamationmark.shield" : "bubble.left.and.text.bubble.right",
                tone: sectionTone,
                count: approvals.count
            )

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
                    isBusy: controller.busyApprovalIds.contains(item.id),
                    onGoToAgent: {
                        controller.openAgentAndResolve(item)
                    },
                    onFocusOnly: {
                        controller.openAgentAndResolve(item)
                    },
                    onOpenDetails: {
                        let hash = item.rawId.hasPrefix("ear_") ? "inbox?request=\(item.rawId)" : "inbox"
                        controller.openConsole(hash: hash)
                    },
                    onToggleSteer: {
                        let anim = EdithTokens.Motion.resolve(
                            EdithTokens.Motion.transition,
                            reduceMotion: reduceMotion,
                            context: renderContext,
                            pointerOnly: true
                        )
                        withAnimation(anim) {
                            if steerOpen {
                                controller.expandedSteerApprovalIds.remove(item.id)
                            } else {
                                controller.expandedSteerApprovalIds.insert(item.id)
                            }
                        }
                    },
                    onSelectOption: { opt in
                        controller.approvalSteerNotes[item.id] = opt
                        let anim = EdithTokens.Motion.resolve(
                            EdithTokens.Motion.transition,
                            reduceMotion: reduceMotion,
                            context: renderContext,
                            pointerOnly: true
                        )
                        withAnimation(anim) {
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
                            guard !ans.isEmpty else { return }
                            controller.resolveApproval(item, decision: "approve", openedAgent: false, optionId: "custom", answerText: ans)
                        } else {
                            controller.resolveApproval(item, decision: decision)
                        }
                    }
                )
            }

            if approvals.count > 4 {
                Button("Review all \(approvals.count) in Console") {
                    controller.openConsole(hash: "inbox")
                }
                .buttonStyle(EdithSecondaryButtonStyle(size: .compact, fullWidth: true))
            }
        }
    }

    private func memoryReviewSection(_ reviews: [ApprovalEntry]) -> some View {
        let quarantineCount = reviews.filter { $0.kind == "quarantine" }.count
        let proposalCount = reviews.count - quarantineCount
        let now = renderContext.currentDate
        let hairline = 1 / max(1, scale)

        return VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
            Button {
                let anim = EdithTokens.Motion.resolve(
                    EdithTokens.Motion.transition,
                    reduceMotion: reduceMotion,
                    context: renderContext,
                    pointerOnly: true
                )
                withAnimation(anim) {
                    showMemoryReview.toggle()
                }
            } label: {
                HStack(spacing: EdithTokens.Space.sm) {
                    Image(systemName: quarantineCount > 0 ? "shield.lefthalf.filled" : "tray.full")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(quarantineCount > 0 ? EdithBrand.warning : EdithBrand.muted)
                    Text("Memory review")
                        .font(EdithTokens.Typography.section)
                        .foregroundStyle(EdithBrand.ink)
                    if proposalCount > 0 {
                        EdithPill("\(proposalCount) \(proposalCount == 1 ? "proposal" : "proposals")", tone: .neutral, shape: .chip, numeric: true)
                    }
                    if quarantineCount > 0 {
                        EdithPill("\(quarantineCount) held for review", tone: .warning, shape: .chip, numeric: true)
                    }
                    Spacer(minLength: EdithTokens.Space.xs)
                    Image(systemName: showMemoryReview ? "chevron.up" : "chevron.down")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(EdithBrand.muted)
                }
                .padding(EdithTokens.Space.md)
                .frame(maxWidth: .infinity, minHeight: EdithTokens.Size.control, alignment: .leading)
                .background(EdithBrand.surface, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.card, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: EdithTokens.Radius.card, style: .continuous)
                        .strokeBorder(quarantineCount > 0 ? EdithBrand.warning.opacity(0.38) : EdithBrand.hairline, lineWidth: hairline)
                )
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Memory review, \(reviews.count) items")
            .accessibilityValue(showMemoryReview ? "Expanded" : "Collapsed")

            if showMemoryReview {
                ForEach(reviews.prefix(6)) { item in
                    let isQuarantine = item.kind == "quarantine"
                    let hasSource = (item.agentLabel?.isEmpty == false) || (item.harness?.isEmpty == false)
                    EdithCard(
                        fill: .surface,
                        tone: isQuarantine ? .warning : .neutral,
                        padding: EdithTokens.Space.md,
                        spacing: EdithTokens.Space.sm
                    ) {
                        HStack(spacing: EdithTokens.Space.sm) {
                            ProviderLogoMark(
                                harness: item.harness,
                                label: item.agentLabel,
                                size: 22,
                                isLive: false,
                                fallbackSymbol: isQuarantine ? "shield.lefthalf.filled" : "tray.full"
                            )
                            VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                                Text(item.title)
                                    .font(EdithTokens.Typography.bodyMedium)
                                    .foregroundStyle(EdithBrand.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                                HStack(spacing: EdithTokens.Space.xs) {
                                    EdithPill(
                                        hasSource ? (item.agentLabel ?? item.harness ?? "Agent-reported") : "Unverified",
                                        tone: hasSource ? .reported : .unverified,
                                        shape: .chip
                                    )
                                    if isQuarantine {
                                        EdithPill("Held for review", tone: .warning, shape: .chip)
                                    } else {
                                        EdithPill("Proposal", tone: .neutral, shape: .chip)
                                    }
                                    if let age = item.relativeAge(now: now) {
                                        Text(age)
                                            .font(EdithTokens.Typography.count)
                                            .foregroundStyle(EdithBrand.muted)
                                    }
                                }
                            }
                            Spacer(minLength: 0)
                        }

                        if let slug = item.project, !slug.isEmpty {
                            Text(slug)
                                .font(EdithTokens.Typography.code)
                                .foregroundStyle(EdithBrand.accent)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }

                        Text(item.subtitle)
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.muted)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(EdithTokens.Space.sm)
                            .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                                    .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                            )

                        HStack(spacing: EdithTokens.Space.sm) {
                            Button("Approve") {
                                controller.resolveApproval(item, decision: "approve")
                            }
                            .buttonStyle(EdithPrimaryButtonStyle(size: .compact))

                            Button("Reject") {
                                controller.resolveApproval(item, decision: "reject")
                            }
                            .buttonStyle(EdithSecondaryButtonStyle(size: .compact))

                            Button("Inspect") {
                                controller.openConsole(hash: "memory")
                            }
                            .buttonStyle(EdithQuietButtonStyle(size: .compact))

                            Spacer()
                        }
                        .disabled(controller.busyApprovalIds.contains(item.id))
                    }
                }

                if reviews.count > 6 {
                    Button("Review all \(reviews.count) in Console") {
                        controller.openConsole(hash: "memory")
                    }
                    .buttonStyle(EdithSecondaryButtonStyle(size: .compact, fullWidth: true))
                }
            }
        }
    }

    private func activeSessionsSection(_ sessions: [ActiveSessionEntry]) -> some View {
        let now = renderContext.currentDate
        let hasWaiting = sessions.contains { $0.presenceState(now: now) == .waiting }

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

        return VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
            EdithSectionHeader("Sessions", systemImage: "terminal", count: sessions.count) {
                if hasWaiting {
                    Button("Dismiss waiting") {
                        let anim = EdithTokens.Motion.resolve(
                            EdithTokens.Motion.transition,
                            reduceMotion: reduceMotion,
                            context: renderContext,
                            pointerOnly: true
                        )
                        withAnimation(anim) {
                            controller.clearWaitingSessions()
                        }
                    }
                    .buttonStyle(EdithQuietButtonStyle(size: .compact))
                    .help("Dismiss waiting sessions")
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
                        let anim = EdithTokens.Motion.resolve(
                            EdithTokens.Motion.transition,
                            reduceMotion: reduceMotion,
                            context: renderContext,
                            pointerOnly: true
                        )
                        withAnimation(anim) {
                            if isGroupExpanded {
                                controller.expandedSessionGroups.remove(group.key)
                            } else {
                                controller.expandedSessionGroups.insert(group.key)
                            }
                        }
                    }
                )

                if isGroupExpanded && !siblings.isEmpty {
                    VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
                        ForEach(siblings) { sibling in
                            renderActiveSessionCard(
                                sibling,
                                siblingCount: 0,
                                isGroupExpanded: false,
                                onToggleGroup: {}
                            )
                        }
                    }
                    .padding(.leading, EdithTokens.Space.md)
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
        let feedOpen = controller.expandedFeedSessionIds.contains(session.id)
        let noteText = controller.sessionSteerNotes[session.id] ?? ""
        let saveRule = controller.sessionSaveRules.contains(session.id)

        ActiveSessionCard(
            session: session,
            steerOpen: steerOpen,
            feedOpen: feedOpen,
            noteText: Binding(
                get: { controller.sessionSteerNotes[session.id] ?? "" },
                set: { controller.sessionSteerNotes[session.id] = $0 }
            ),
            saveRule: saveRule,
            isBusy: controller.busySessionSteerIds.contains(session.id),
            siblingCount: siblingCount,
            isGroupExpanded: isGroupExpanded,
            onToggleGroup: onToggleGroup,
            onDismiss: {
                let anim = EdithTokens.Motion.resolve(
                    EdithTokens.Motion.transition,
                    reduceMotion: reduceMotion,
                    context: renderContext,
                    pointerOnly: true
                )
                withAnimation(anim) {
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
            onToggleFeed: {
                let anim = EdithTokens.Motion.resolve(
                    EdithTokens.Motion.transition,
                    reduceMotion: reduceMotion,
                    context: renderContext,
                    pointerOnly: true
                )
                withAnimation(anim) {
                    if feedOpen {
                        controller.expandedFeedSessionIds.remove(session.id)
                    } else {
                        controller.expandedFeedSessionIds.insert(session.id)
                    }
                }
            },
            onToggleSteer: {
                let anim = EdithTokens.Motion.resolve(
                    EdithTokens.Motion.transition,
                    reduceMotion: reduceMotion,
                    context: renderContext,
                    pointerOnly: true
                )
                withAnimation(anim) {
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
        let now = renderContext.currentDate

        return VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
            EdithSectionHeader("Agent usage", systemImage: "chart.bar") {
                Button("Console") {
                    controller.openConsole(hash: "usage")
                }
                .buttonStyle(EdithQuietButtonStyle(size: .compact, active: true))
            }

            EdithCard(fill: .surface, tone: .neutral, padding: 0, spacing: 0) {
                ForEach(Array(visible.enumerated()), id: \.element.id) { index, item in
                    if index > 0 {
                        EdithHairline()
                    }
                    VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
                        HStack(alignment: .center, spacing: EdithTokens.Space.sm) {
                            ProviderLogoMark(harness: item.harness, label: item.label, size: 22, isLive: false)
                            Text(item.label)
                                .font(EdithTokens.Typography.bodyMedium)
                                .foregroundStyle(EdithBrand.ink)
                                .lineLimit(1)
                            if let plan = item.planType, !plan.isEmpty {
                                EdithPill(plan.capitalized, tone: .neutral, shape: .chip)
                            }
                            Spacer(minLength: EdithTokens.Space.xs)
                            if let tok = item.formattedTodayTokens {
                                Text("Today (UTC) · \(tok)")
                                    .font(EdithTokens.Typography.count)
                                    .foregroundStyle(EdithBrand.muted)
                            }
                        }

                        if !item.windows.isEmpty {
                            ForEach(item.windows) { window in
                                VStack(alignment: .leading, spacing: EdithTokens.Space.xs) {
                                    HStack {
                                        Text(window.shortLabel)
                                            .font(EdithTokens.Typography.metadata)
                                            .foregroundStyle(EdithBrand.muted)
                                        Spacer()
                                        Text(window.formattedRemaining)
                                            .font(EdithTokens.Typography.count)
                                            .foregroundStyle(window.toneColor)
                                    }
                                    GeometryReader { geo in
                                        let ratio = min(1.0, max(0.0, window.remainingPercent / 100.0))
                                        ZStack(alignment: .leading) {
                                            Capsule()
                                                .fill(EdithBrand.raised)
                                            if ratio > 0 {
                                                Capsule()
                                                    .fill(window.toneColor)
                                                    .frame(width: geo.size.width * ratio)
                                            }
                                        }
                                    }
                                    .frame(height: 4)
                                    if let reset = window.resetSummary(now: now) {
                                        Text(reset)
                                            .font(EdithTokens.Typography.metadata)
                                            .foregroundStyle(EdithBrand.muted)
                                    }
                                }
                            }
                        } else if item.quotaSupported {
                            Text("Awaiting next turn")
                                .font(EdithTokens.Typography.metadata)
                                .foregroundStyle(EdithBrand.muted)
                        } else {
                            Text("Quota not exposed")
                                .font(EdithTokens.Typography.metadata)
                                .foregroundStyle(EdithBrand.muted)
                        }
                    }
                    .padding(EdithTokens.Space.md)
                }
            }

            if items.count > 3 {
                Button(showAllAgentUsage ? "Show fewer" : "Show all (\(items.count))") {
                    let anim = EdithTokens.Motion.resolve(
                        EdithTokens.Motion.transition,
                        reduceMotion: reduceMotion,
                        context: renderContext,
                        pointerOnly: true
                    )
                    withAnimation(anim) {
                        showAllAgentUsage.toggle()
                    }
                }
                .buttonStyle(EdithQuietButtonStyle(size: .compact))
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
        let showComposer = controller.showDelegateComposer || (!controller.delegateComposerDismissed && ov.activeTasks.isEmpty && !targets.isEmpty)
        let hairline = 1 / max(1, scale)

        let activeDrains = ov.pendingDrains.filter {
            $0.status == "waiting_for_checkpoint" || $0.status == "launching"
        }

        return VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
            EdithSectionHeader(
                "Tasks and handoffs",
                systemImage: "arrow.triangle.branch",
                count: ov.activeTasks.isEmpty ? nil : ov.activeTasks.count
            ) {
                HStack(spacing: EdithTokens.Space.xs) {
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
                                title: "Phone permission prompts",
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
                            HStack(spacing: EdithTokens.Space.xs) {
                                Image(systemName: "terminal")
                                    .font(.system(size: 10, weight: .medium))
                                Text(ov.preferredTerminal == "auto" ? (ov.terminals.first?.label ?? "Terminal") : ov.preferredTerminal.capitalized)
                                    .font(EdithTokens.Typography.compact)
                                Image(systemName: "chevron.down")
                                    .font(.system(size: 8.5, weight: .semibold))
                                    .foregroundStyle(EdithBrand.muted)
                            }
                            .foregroundStyle(EdithBrand.ink)
                            .padding(.horizontal, EdithTokens.Space.sm)
                            .frame(minHeight: EdithTokens.Size.compactControl)
                            .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                                    .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                            )
                        }
                        .fixedSize()
                    }
                    Button(showComposer ? "Close" : "Delegate") {
                        let anim = EdithTokens.Motion.resolve(
                            EdithTokens.Motion.transition,
                            reduceMotion: reduceMotion,
                            context: renderContext,
                            pointerOnly: true
                        )
                        withAnimation(anim) {
                            if showComposer {
                                controller.showDelegateComposer = false
                                controller.delegateComposerDismissed = true
                            } else {
                                controller.showDelegateComposer = true
                                controller.delegateComposerDismissed = false
                            }
                        }
                    }
                    .buttonStyle(EdithQuietButtonStyle(size: .compact, active: !showComposer))
                }
            }

            ForEach(activeDrains) { drain in
                gracefulDrainBanner(drain)
            }

            if showComposer {
                EdithCard(fill: .surface, tone: .accent, padding: EdithTokens.Space.md, spacing: EdithTokens.Space.sm) {
                    EdithTextField(placeholder: "Describe the task…", text: $controller.delegatePrompt) {
                        controller.launchQuickDelegate(ov: ov, viaKeyboard: true)
                    }

                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: EdithTokens.Space.xs) {
                            delegateFolderMenu(folders: folders, selectedPath: selectedFolderPath, selectedLabel: selectedFolderLabel)
                            delegateSphereMenu(ov: ov)
                            delegateTargetMenu(targets: targets, selectedTarget: selectedTarget)
                            Spacer(minLength: 0)
                        }
                        VStack(alignment: .leading, spacing: EdithTokens.Space.xs) {
                            HStack(spacing: EdithTokens.Space.xs) {
                                delegateFolderMenu(folders: folders, selectedPath: selectedFolderPath, selectedLabel: selectedFolderLabel)
                                delegateSphereMenu(ov: ov)
                                Spacer(minLength: 0)
                            }
                            delegateTargetMenu(targets: targets, selectedTarget: selectedTarget)
                        }
                    }

                    if needsGrant, let target = selectedTarget {
                        EdithNotice(
                            tone: .warning,
                            title: "\(target.label) lacks \(controller.delegateSphere) access."
                        )
                    }

                    HStack {
                        Spacer()
                        let launchLabel: String = {
                            if needsGrant, let target = selectedTarget, target.canManageScope {
                                return "Grant \(controller.delegateSphere) and launch"
                            }
                            return "Launch"
                        }()
                        let launching = controller.isLaunchingHandoff && controller.busyTaskId == nil
                        Button(launchLabel) {
                            controller.launchQuickDelegate(ov: ov)
                        }
                        .buttonStyle(EdithPrimaryButtonStyle(size: .compact, isLoading: launching, loadingVariant: .drive))
                        .disabled(
                            controller.isLaunchingHandoff
                            || controller.delegatePrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            || targets.isEmpty
                        )
                    }
                }
            }

            if !ov.activeTasks.isEmpty {
                VStack(spacing: EdithTokens.Space.sm) {
                    ForEach(ov.activeTasks.prefix(4)) { task in
                        handoffTaskRow(task, ov: ov, targets: targets, folders: folders)
                    }
                }
            }
        }
    }

    private func delegateFolderMenu(
        folders: [WorkspaceFolderEntry],
        selectedPath: String,
        selectedLabel: String
    ) -> some View {
        let hairline = 1 / max(1, scale)
        return NativeMenuButton(entries: {
            var items: [NativeMenuEntry] = folders.map { folder in
                .item(
                    title: "\(folder.label) · \(folder.displayPath)",
                    checked: selectedPath == folder.path,
                    action: { controller.delegateCwd = folder.path }
                )
            }
            if !folders.isEmpty { items.append(.divider) }
            items.append(.item(title: "Choose folder…") {
                controller.chooseFolder { picked in
                    controller.delegateCwd = picked
                }
            })
            items.append(.item(title: "Home folder", checked: selectedPath.isEmpty) {
                controller.delegateCwd = ""
            })
            return items
        }) {
            HStack(spacing: EdithTokens.Space.xs) {
                Image(systemName: "folder")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(EdithBrand.accent)
                Text(selectedLabel)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Image(systemName: "chevron.down")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(EdithBrand.muted)
            }
            .font(EdithTokens.Typography.compact)
            .foregroundStyle(EdithBrand.ink)
            .padding(.horizontal, EdithTokens.Space.sm)
            .frame(minHeight: EdithTokens.Size.compactControl)
            .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                    .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
            )
        }
        .fixedSize()
    }

    private func delegateSphereMenu(ov: AdminOverview) -> some View {
        let hairline = 1 / max(1, scale)
        return NativeMenuButton(entries: {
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
            HStack(spacing: EdithTokens.Space.xs) {
                Image(systemName: "shield")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(EdithBrand.accent)
                Text(controller.delegateSphere)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(EdithBrand.muted)
            }
            .font(EdithTokens.Typography.compact)
            .foregroundStyle(EdithBrand.ink)
            .padding(.horizontal, EdithTokens.Space.sm)
            .frame(minHeight: EdithTokens.Size.compactControl)
            .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                    .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
            )
        }
        .fixedSize()
    }

    private func delegateTargetMenu(targets: [HandoffTarget], selectedTarget: HandoffTarget?) -> some View {
        let hairline = 1 / max(1, scale)
        return NativeMenuButton(entries: {
            targets.map { t in
                .item(
                    title: "\(t.label) · \(t.actionCaption)",
                    checked: selectedTarget?.id == t.id,
                    action: { controller.delegateTargetId = t.id }
                )
            }
        }) {
            HStack(spacing: EdithTokens.Space.xs) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(EdithBrand.accent)
                Text(selectedTarget?.label ?? "Select agent")
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(EdithBrand.muted)
            }
            .font(EdithTokens.Typography.compact)
            .foregroundStyle(EdithBrand.ink)
            .padding(.horizontal, EdithTokens.Space.sm)
            .frame(minHeight: EdithTokens.Size.compactControl)
            .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                    .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
            )
        }
        .fixedSize()
    }

    private func gracefulDrainBanner(_ drain: PendingDrainEntry) -> some View {
        EdithCard(fill: .surface, tone: .warning, padding: EdithTokens.Space.md, spacing: EdithTokens.Space.sm) {
            HStack(spacing: EdithTokens.Space.sm) {
                ProviderLogoMark(harness: drain.sourceRuntime, label: drain.sourceLabel, size: 20, isLive: false)
                Image(systemName: "arrow.right")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(EdithBrand.warning)
                ProviderLogoMark(harness: drain.targetHarness, label: drain.targetLabel, size: 20, isLive: false)
                Text(
                    drain.status == "launching"
                        ? "Launching \(drain.targetLabel)…"
                        : "\(drain.sourceLabel) → \(drain.targetLabel)"
                )
                .font(EdithTokens.Typography.bodyMedium)
                .foregroundStyle(EdithBrand.ink)
                .lineLimit(1)
                Spacer()
                if drain.status == "waiting_for_checkpoint" {
                    EdithPill("\(drain.remainingSecs)s", tone: .warning, shape: .chip, numeric: true)
                }
            }

            Text(
                drain.promptInjected
                    ? "Sent · Waiting for checkpoint"
                    : "Queued for \(drain.sourceLabel)’s next step."
            )
            .font(EdithTokens.Typography.metadata)
            .foregroundStyle(EdithBrand.muted)
            .fixedSize(horizontal: false, vertical: true)

            if drain.status == "waiting_for_checkpoint" {
                let isDrainBusy = controller.busyDrainIds.contains(drain.id)
                HStack(spacing: EdithTokens.Space.sm) {
                    Button(isDrainBusy ? "Launching…" : "Launch now") {
                        controller.forceLaunchDrain(drain.id)
                    }
                    .buttonStyle(EdithPrimaryButtonStyle(size: .compact, isLoading: isDrainBusy, loadingVariant: .drive))
                    .disabled(isDrainBusy || controller.isLaunchingHandoff)

                    Button("Cancel") {
                        controller.cancelDrain(drain.id)
                    }
                    .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                    .disabled(isDrainBusy)

                    Spacer()
                }
            }
        }
    }

    private func handoffTaskRow(
        _ task: HandoffTaskEntry,
        ov: AdminOverview,
        targets: [HandoffTarget],
        folders: [WorkspaceFolderEntry]
    ) -> some View {
        let hairline = 1 / max(1, scale)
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

        return EdithCard(fill: .surface, tone: .neutral, padding: EdithTokens.Space.md, spacing: EdithTokens.Space.sm) {
            HStack(alignment: .firstTextBaseline, spacing: EdithTokens.Space.sm) {
                Text(task.title)
                    .font(EdithTokens.Typography.bodyMedium)
                    .foregroundStyle(EdithBrand.ink)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: EdithTokens.Space.xs)
                EdithPill(Self.displaySphereLabel(task.sphere), tone: .accent, shape: .chip)
            }

            WrapChipFlow(spacing: EdithTokens.Space.xs) {
                EdithPill("Agent-reported", tone: .reported, shape: .chip)
                if let active = task.activeAgent, !active.isEmpty {
                    EdithPill("Session in repo · \(active)", tone: .neutral, shape: .chip)
                }
                if let assigned = task.assignedTo, !assigned.isEmpty {
                    EdithPill("Assigned to \(assigned)", tone: .neutral, shape: .chip)
                }
            }

            if !task.next.isEmpty || !task.objective.isEmpty {
                Text(task.next.isEmpty ? task.objective : task.next)
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: EdithTokens.Space.sm) {
                NativeMenuButton(entries: {
                    var items: [NativeMenuEntry] = folders.map { folder in
                        .item(
                            title: "\(folder.label) · \(folder.displayPath)",
                            checked: chosenCwd == folder.path,
                            action: { controller.taskSelectedFolders[task.id] = folder.path }
                        )
                    }
                    if !folders.isEmpty { items.append(.divider) }
                    items.append(.item(title: "Choose folder…") {
                        controller.chooseFolder { picked in
                            controller.taskSelectedFolders[task.id] = picked
                        }
                    })
                    items.append(.item(title: "Home folder", checked: chosenCwd.isEmpty) {
                        controller.taskSelectedFolders[task.id] = ""
                    })
                    return items
                }) {
                    HStack(spacing: EdithTokens.Space.xs) {
                        Image(systemName: "folder")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(EdithBrand.accent)
                        Text(chosenFolderLabel)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 8.5, weight: .semibold))
                            .foregroundStyle(EdithBrand.muted)
                    }
                    .font(EdithTokens.Typography.compact)
                    .foregroundStyle(EdithBrand.ink)
                    .padding(.horizontal, EdithTokens.Space.sm)
                    .frame(minHeight: EdithTokens.Size.compactControl)
                    .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                            .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                    )
                }
                .fixedSize()

                Spacer()

                if controller.busyTaskId == task.id {
                    HStack(spacing: EdithTokens.Space.xs) {
                        EdithPixelLoader(variant: .drive, size: EdithTokens.Size.loader, label: "Handing off task", tint: EdithBrand.accentInk, accessible: false)
                        Text("Handing off…")
                            .font(EdithTokens.Typography.compact)
                    }
                    .foregroundStyle(EdithBrand.accentInk)
                    .padding(.horizontal, EdithTokens.Space.sm)
                    .frame(minHeight: EdithTokens.Size.compactControl)
                    .background(EdithBrand.accent, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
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
                                        ? "Grant \(task.sphere) and launch \(target.label)"
                                        : "\(target.label) (no access to \(task.sphere))"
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
                        HStack(spacing: EdithTokens.Space.xs) {
                            Text("Hand off")
                                .font(EdithTokens.Typography.compact)
                            Image(systemName: "chevron.down")
                                .font(.system(size: 8.5, weight: .bold))
                        }
                        .padding(.horizontal, EdithTokens.Space.sm)
                        .frame(minHeight: EdithTokens.Size.compactControl)
                        .background(EdithBrand.accent, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
                        .foregroundStyle(EdithBrand.accentInk)
                    }
                    .fixedSize()
                }
            }
        }
    }

    private func localAgentsSection(_ ov: AdminOverview) -> some View {
        let ordered = Self.prioritizedLocalAgents(detectedAgents, activeSessions: ov.activeSessions)
        let visibleAgents = showAllLocalAgents ? ordered : Array(ordered.prefix(5))
        let connectedCount = ordered.filter(\.connected).count
        return VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
            EdithSectionHeader("AI apps & agents", systemImage: "desktopcomputer") {
                if unconnectedDetectedCount > 0 {
                    Button {
                        controller.connectAllInstalled()
                    } label: {
                        HStack(spacing: EdithTokens.Space.xs) {
                            Text("Connect all")
                                .lineLimit(1)
                            EdithPill("\(unconnectedDetectedCount)", tone: .accent, shape: .chip, numeric: true)
                        }
                    }
                    .buttonStyle(EdithQuietButtonStyle(size: .compact, active: true))
                    .fixedSize(horizontal: true, vertical: false)
                } else if !ordered.isEmpty {
                    Text("\(connectedCount)/\(ordered.count) connected")
                        .font(EdithTokens.Typography.count)
                        .foregroundStyle(EdithBrand.muted)
                }
            }

            if ordered.isEmpty {
                EdithEmptyState(
                    systemImage: "desktopcomputer",
                    title: "No AI apps detected yet",
                    description: "Install an AI assistant or coding app on this Mac."
                )
            } else {
                EdithCard(fill: .surface, tone: .neutral, padding: 0, spacing: 0) {
                    ForEach(Array(visibleAgents.enumerated()), id: \.element.id) { index, agent in
                        if index > 0 {
                            EdithHairline()
                        }
                        localAgentRow(
                            agent,
                            spheres: ov.spheres,
                            companionLinked: ov.daemon.companionLinked
                        )
                    }
                }

                if ordered.count > 5 {
                    Button(showAllLocalAgents ? "Show fewer" : "Show all \(ordered.count)") {
                        let anim = EdithTokens.Motion.resolve(
                            EdithTokens.Motion.transition,
                            reduceMotion: reduceMotion,
                            context: renderContext,
                            pointerOnly: true
                        )
                        withAnimation(anim) {
                            showAllLocalAgents.toggle()
                        }
                    }
                    .buttonStyle(EdithQuietButtonStyle(size: .compact))
                    .help(showAllLocalAgents ? "Show fewer detected agents" : "Show all \(ordered.count) detected agents")
                    .accessibilityLabel(showAllLocalAgents ? "Show fewer agents" : "Show all \(ordered.count) agents")
                }
            }

            if !undetectedAgents.isEmpty {
                DisclosureGroup(isExpanded: $showOtherTools) {
                    EdithCard(fill: .surface, tone: .neutral, padding: 0, spacing: 0) {
                        ForEach(Array(undetectedAgents.enumerated()), id: \.element.id) { idx, tool in
                            if idx > 0 {
                                EdithHairline()
                            }
                            HStack(spacing: EdithTokens.Space.sm) {
                                ProviderLogoMark(
                                    harness: tool.harness,
                                    label: tool.label,
                                    size: 22,
                                    isLive: false,
                                    isMuted: true,
                                    fallbackSymbol: tool.iconSymbol
                                )
                                Text(tool.friendlyLabel)
                                    .font(EdithTokens.Typography.body)
                                    .foregroundStyle(EdithBrand.muted)
                                    .lineLimit(1)
                                Spacer()
                                Button("Connect") {
                                    controller.connectAgent(tool.harness)
                                }
                                .buttonStyle(EdithSecondaryButtonStyle(size: .compact, isLoading: controller.busyHarnesses.contains(tool.harness), loadingVariant: .dots))
                                .fixedSize(horizontal: true, vertical: false)
                                .disabled(controller.busyHarnesses.contains(tool.harness))
                            }
                            .padding(.horizontal, EdithTokens.Space.md)
                            .padding(.vertical, EdithTokens.Space.sm)
                        }
                    }
                    .padding(.top, EdithTokens.Space.xs)
                } label: {
                    HStack(spacing: EdithTokens.Space.xs) {
                        Text("Other supported apps")
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.muted)
                        EdithPill("\(undetectedAgents.count)", tone: .neutral, shape: .chip, numeric: true)
                    }
                }
            }
        }
    }

    private func localAgentRow(_ agent: LocalAgentEntry, spheres: [SphereEntry], companionLinked: Bool) -> some View {
        let isExpanded = expandedId == "local:\(agent.harness)"
        let isBusy = controller.busyHarnesses.contains(agent.harness)

        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: EdithTokens.Space.sm) {
                ProviderLogoMark(
                    harness: agent.harness,
                    label: agent.label,
                    size: 26,
                    isLive: false,
                    isMuted: !agent.connected,
                    fallbackSymbol: agent.iconSymbol
                )

                VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                    Text(agent.friendlyLabel)
                        .font(EdithTokens.Typography.bodyMedium)
                        .foregroundStyle(EdithBrand.ink)
                        .lineLimit(1)
                    Text(agentSubtitle(agent))
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if agent.connected && agent.connectionMode == "hub" {
                    Button {
                        controller.delegateTargetId = "local:\(agent.harness)"
                        controller.delegateComposerDismissed = false
                        let anim = EdithTokens.Motion.resolve(
                            EdithTokens.Motion.transition,
                            reduceMotion: reduceMotion,
                            context: renderContext,
                            pointerOnly: true
                        )
                        withAnimation(anim) {
                            controller.showDelegateComposer = true
                        }
                    } label: {
                        Image(systemName: "paperplane")
                            .font(.system(size: 11, weight: .medium))
                    }
                    .buttonStyle(EdithIconButtonStyle(size: EdithTokens.Size.compactControl, radius: EdithTokens.Radius.chip))
                    .help("Delegate task to \(agent.friendlyLabel)")
                    .accessibilityLabel("Delegate task to \(agent.friendlyLabel)")
                    .disabled(isBusy)

                    Button {
                        let anim = EdithTokens.Motion.resolve(
                            EdithTokens.Motion.transition,
                            reduceMotion: reduceMotion,
                            context: renderContext,
                            pointerOnly: true
                        )
                        withAnimation(anim) {
                            expandedId = isExpanded ? nil : "local:\(agent.harness)"
                        }
                    } label: {
                        let scope = controller.effectiveScope(connectionId: agent.connectionId, accessMode: agent.accessMode, spheres: agent.spheres)
                        HStack(spacing: EdithTokens.Space.xs) {
                            Text(scope.accessMode == "read" ? "Read-only" : "Permissions")
                                .lineLimit(1)
                            Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                .font(.system(size: 8.5, weight: .semibold))
                        }
                    }
                    .buttonStyle(EdithQuietButtonStyle(size: .compact, active: true, isLoading: isBusy, loadingVariant: .dots))
                    .fixedSize(horizontal: true, vertical: false)
                    .disabled(isBusy)
                    .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
                } else {
                    Button(agent.connected ? "Reconnect" : "Connect") {
                        controller.connectAgent(agent.harness)
                    }
                    .buttonStyle(EdithSecondaryButtonStyle(size: .compact, isLoading: isBusy, loadingVariant: .dots))
                    .fixedSize(horizontal: true, vertical: false)
                    .disabled(isBusy)
                }
            }
            .padding(.horizontal, EdithTokens.Space.md)
            .padding(.vertical, EdithTokens.Space.sm)

            if isExpanded {
                EdithHairline()
                VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
                    if companionLinked, let connId = agent.connectionId {
                        let scope = controller.effectiveScope(connectionId: connId, accessMode: agent.accessMode, spheres: agent.spheres)
                        scopeEditor(
                            connectionId: connId,
                            tokenName: agent.tokenName,
                            currentMode: scope.accessMode,
                            currentSpheres: scope.spheres,
                            availableSpheres: spheres
                        )
                    } else if companionLinked {
                        Text("Reconnect to manage space permissions.")
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.muted)
                    } else {
                        Text("Sign in on this Mac to edit permissions.")
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.muted)
                    }

                    HStack(spacing: EdithTokens.Space.sm) {
                        Button("Disconnect") {
                            controller.disconnectAgent(agent.harness)
                        }
                        .buttonStyle(EdithDangerButtonStyle(size: .compact))
                        .fixedSize(horizontal: true, vertical: false)
                        .disabled(isBusy)

                        Spacer()

                        if !agent.connected || agent.connectionId == nil {
                            Button("Reconnect") {
                                controller.connectAgent(agent.harness)
                            }
                            .buttonStyle(EdithQuietButtonStyle(size: .compact, active: true))
                            .fixedSize(horizontal: true, vertical: false)
                            .disabled(isBusy)
                        }
                    }
                }
                .padding(EdithTokens.Space.md)
                .background(EdithBrand.raised)
            }
        }
    }

    private func cloudConnectionsSection(_ ov: AdminOverview) -> some View {
        VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
            EdithSectionHeader("Cloud AI apps", systemImage: "globe", count: ov.cloudConnections.count)

            EdithCard(fill: .surface, tone: .neutral, padding: 0, spacing: 0) {
                ForEach(Array(ov.cloudConnections.enumerated()), id: \.element.id) { index, conn in
                    if index > 0 {
                        EdithHairline()
                    }
                    let isExpanded = expandedId == "cloud:\(conn.id)"
                    VStack(alignment: .leading, spacing: 0) {
                        Button {
                            let anim = EdithTokens.Motion.resolve(
                                EdithTokens.Motion.transition,
                                reduceMotion: reduceMotion,
                                context: renderContext,
                                pointerOnly: true
                            )
                            withAnimation(anim) {
                                expandedId = isExpanded ? nil : "cloud:\(conn.id)"
                            }
                        } label: {
                            HStack(spacing: EdithTokens.Space.sm) {
                                ProviderLogoMark(
                                    harness: conn.harness,
                                    label: conn.displayName,
                                    size: 26,
                                    isLive: false,
                                    fallbackSymbol: conn.kind == "oauth" ? "globe" : "key.fill"
                                )
                                VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                                    let scope = controller.effectiveScope(connectionId: conn.id, accessMode: conn.accessMode, spheres: conn.spheres)
                                    Text(conn.displayName)
                                        .font(EdithTokens.Typography.bodyMedium)
                                        .foregroundStyle(EdithBrand.ink)
                                        .lineLimit(1)
                                    Text(Self.formatScopeSummary(accessMode: scope.accessMode, spheres: scope.spheres))
                                        .font(EdithTokens.Typography.metadata)
                                        .foregroundStyle(EdithBrand.muted)
                                        .lineLimit(2)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)

                                Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(EdithBrand.muted)
                            }
                            .padding(.horizontal, EdithTokens.Space.md)
                            .padding(.vertical, EdithTokens.Space.sm)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("\(conn.displayName) permissions")
                        .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")

                        if isExpanded {
                            let scope = controller.effectiveScope(connectionId: conn.id, accessMode: conn.accessMode, spheres: conn.spheres)
                            EdithHairline()
                            scopeEditor(
                                connectionId: conn.id,
                                tokenName: conn.kind == "token" ? conn.name : nil,
                                currentMode: scope.accessMode,
                                currentSpheres: scope.spheres,
                                availableSpheres: ov.spheres
                            )
                            .padding(EdithTokens.Space.md)
                            .background(EdithBrand.raised)
                        }
                    }
                }
            }
        }
    }

    private func scopeEditor(
        connectionId: String,
        tokenName: String?,
        currentMode: String,
        currentSpheres: [String],
        availableSpheres: [SphereEntry]
    ) -> some View {
        let hairline = 1 / max(1, scale)
        let allSelected = currentSpheres.contains("all") || currentSpheres.isEmpty
        let isSaving = controller.savingScopeConnectionIds.contains(connectionId)

        return VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
            HStack(spacing: EdithTokens.Space.xxs) {
                HostPill(title: "Read and write", selected: currentMode != "read") {
                    controller.updateScope(connectionId: connectionId, tokenName: tokenName, accessMode: "read_write", spheres: currentSpheres)
                }
                HostPill(title: "Read-only", selected: currentMode == "read") {
                    controller.updateScope(connectionId: connectionId, tokenName: tokenName, accessMode: "read", spheres: currentSpheres)
                }
            }
            .padding(3)
            .background(EdithBrand.sunken, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous)
                    .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
            )
            .disabled(isSaving)
            .opacity(isSaving ? 0.55 : 1)

            WrapChipFlow(spacing: EdithTokens.Space.xs) {
                SphereToggleChip(label: "All spaces", selected: allSelected) {
                    controller.updateScope(connectionId: connectionId, tokenName: tokenName, accessMode: currentMode, spheres: ["all"])
                }
                ForEach(availableSpheres) { sp in
                    let isOn = !allSelected && currentSpheres.contains(sp.slug)
                    SphereToggleChip(label: sp.label ?? sp.slug.capitalized, selected: isOn) {
                        controller.toggleCompartmentScope(
                            connectionId: connectionId,
                            tokenName: tokenName,
                            accessMode: currentMode,
                            currentSpheres: currentSpheres,
                            toggling: sp.slug
                        )
                    }
                }
            }
            .disabled(isSaving)
            .opacity(isSaving ? 0.55 : 1)

            if isSaving {
                HStack(spacing: EdithTokens.Space.sm) {
                    EdithPixelLoader(variant: .dots, size: EdithTokens.Size.loader, label: "Saving permissions", accessible: false)
                    Text("Saving permissions…")
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)
                }
            }

            if let hint = controller.scopeHints[connectionId] {
                EdithNotice(tone: .warning, title: hint) {
                    HStack {
                        Spacer()
                        Button("All spaces") {
                            controller.updateScope(connectionId: connectionId, tokenName: tokenName, accessMode: currentMode, spheres: ["all"])
                        }
                        .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                        .fixedSize(horizontal: true, vertical: false)
                        .disabled(isSaving)
                    }
                }
            }

            if let saveError = controller.scopeSaveErrors[connectionId] {
                EdithNotice(tone: .danger, title: saveError.message) {
                    HStack {
                        Spacer()
                        Button("Retry") {
                            controller.retryScopeSave(connectionId: connectionId)
                        }
                        .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                        .disabled(isSaving)
                    }
                }
            }
        }
    }

    private var quickRuleSection: some View {
        VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
            EdithSectionHeader("Quick privacy rule", systemImage: "lock.shield")

            HStack(spacing: EdithTokens.Space.sm) {
                EdithTextField(
                    placeholder: "Never let Cursor read personal notes",
                    text: $controller.ruleInput,
                    fill: EdithBrand.surface
                ) {
                    controller.previewRule()
                }
                .disabled(controller.isCompilingRule)
                .onChange(of: controller.ruleInput) { _, newValue in
                    if let existing = controller.compiledRule,
                       existing.sourceNl != newValue.trimmingCharacters(in: .whitespacesAndNewlines) {
                        controller.compiledRule = nil
                    }
                    controller.ruleError = nil
                }

                Button("Preview") {
                    controller.previewRule()
                }
                .buttonStyle(EdithSecondaryButtonStyle(isLoading: controller.isCompilingRule, loadingVariant: .dots))
                .disabled(controller.isCompilingRule || controller.ruleInput.trimmingCharacters(in: .whitespaces).isEmpty)
            }

            if let err = controller.ruleError {
                EdithNotice(tone: .danger, title: err)
            }

            if let rule = controller.compiledRule {
                EdithCard(fill: .surface, tone: .accent, padding: EdithTokens.Space.md, spacing: EdithTokens.Space.sm) {
                    Text(rule.backTranslation)
                        .font(EdithTokens.Typography.body)
                        .foregroundStyle(EdithBrand.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: EdithTokens.Space.sm) {
                        Button("Cancel") {
                            controller.compiledRule = nil
                        }
                        .buttonStyle(EdithQuietButtonStyle(size: .compact))
                        .disabled(controller.isCompilingRule)

                        Spacer()

                        Button("Enable rule") {
                            controller.saveCompiledRule()
                        }
                        .buttonStyle(EdithPrimaryButtonStyle(size: .compact, isLoading: controller.isCompilingRule, loadingVariant: .dots))
                        .disabled(controller.isCompilingRule)
                    }
                }
            }
        }
    }

    private var quickJumpSection: some View {
        VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
            EdithSectionHeader("Workspace", systemImage: "square.grid.2x2")

            LazyVGrid(
                columns: [
                    GridItem(.fixed(176), spacing: EdithTokens.Space.sm),
                    GridItem(.fixed(176), spacing: EdithTokens.Space.sm),
                ],
                spacing: EdithTokens.Space.sm
            ) {
                QuickLinkButton(title: "Workboard", systemImage: "rectangle.3.group") {
                    controller.openConsole(hash: "workboard")
                }
                QuickLinkButton(title: "Activity", systemImage: "waveform.path.ecg") {
                    controller.openConsole(hash: "activity")
                }
                QuickLinkButton(title: "Memory", systemImage: "brain") {
                    controller.openConsole(hash: "memory")
                }
                QuickLinkButton(title: "Spaces", systemImage: "shield.lefthalf.filled") {
                    controller.openConsole(hash: "spheres")
                }
            }
        }
    }

    private func syncIssueBanner(_ failedCount: Int) -> some View {
        let hairline = 1 / max(1, scale)
        return HStack(spacing: EdithTokens.Space.xs) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(EdithBrand.warning)
                .accessibilityHidden(true)

            Text("\(failedCount) \(failedCount == 1 ? "event" : "events") couldn’t sync")
                .font(EdithTokens.Typography.compact)
                .foregroundStyle(EdithBrand.ink)
                .lineLimit(1)
                .truncationMode(.tail)

            Spacer(minLength: EdithTokens.Space.xs)

            Button(controller.isBusy ? "Retrying…" : "Retry") {
                controller.syncNow()
            }
            .buttonStyle(EdithSecondaryButtonStyle(size: .compact, isLoading: controller.isBusy, loadingVariant: .dots))
            .disabled(controller.isBusy)
            .help("Retry syncing failed events")
            .accessibilityLabel("Retry syncing failed events")

            Button("Discard…") {
                confirmDiscardFailedSync = true
            }
            .buttonStyle(EdithQuietButtonStyle(size: .compact))
            .disabled(controller.isBusy)
            .help("Discard failed sync events")
            .accessibilityLabel("Discard failed sync events")
            .confirmationDialog(
                "Discard \(failedCount) failed \(failedCount == 1 ? "event" : "events")?",
                isPresented: $confirmDiscardFailedSync,
                titleVisibility: .visible
            ) {
                Button("Discard failed events", role: .destructive) {
                    controller.dismissFailedSync()
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("These unsynced events will be permanently removed from this Mac.")
            }
        }
        .padding(.horizontal, EdithTokens.Space.sm)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(EdithBrand.warningTint, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous)
                .strokeBorder(EdithBrand.warning.opacity(0.36), lineWidth: hairline)
        )
    }

    private var offlineSection: some View {
        HubStartupCard(
            phase: controller.hubBootPhase,
            onStart: { controller.probeAndStartIfNeeded(userInitiated: true) },
            onCancel: { controller.cancelHubStartup() }
        )
    }

    private var footerSection: some View {
        HStack(spacing: EdithTokens.Space.sm) {
            Button("Open Console") {
                controller.openConsole()
            }
            .buttonStyle(EdithPrimaryButtonStyle(fullWidth: true))
            .help("Open Console")
            .accessibilityLabel("Open Console")

            Button("Setup guide") {
                controller.openWelcomeWindow()
            }
            .buttonStyle(EdithSecondaryButtonStyle(size: .regular))
            .fixedSize(horizontal: true, vertical: false)
            .help("Open welcome and setup guide")
            .accessibilityLabel("Setup guide")

            if controller.overview?.daemon.companionLinked == true {
                Button {
                    controller.unlinkMac()
                } label: {
                    Image(systemName: "rectangle.portrait.and.arrow.right")
                        .font(.system(size: 13, weight: .medium))
                }
                .buttonStyle(EdithIconButtonStyle(quiet: true))
                .help("Sign out on this Mac")
                .accessibilityLabel("Sign out on this Mac")
            }

            Button {
                controller.shutdownForQuit()
            } label: {
                Image(systemName: "power")
                    .font(.system(size: 13, weight: .medium))
            }
            .buttonStyle(EdithIconButtonStyle(quiet: true))
            .help("Quit Edith")
            .accessibilityLabel("Quit Edith")
        }
    }

    private func agentSubtitle(_ agent: LocalAgentEntry) -> String {
        if !agent.connected {
            return "Installed on this Mac"
        }
        if agent.connectionMode != "hub" {
            return "Connected directly"
        }
        let scope = controller.effectiveScope(connectionId: agent.connectionId, accessMode: agent.accessMode, spheres: agent.spheres)
        return Self.formatScopeSummary(accessMode: scope.accessMode, spheres: scope.spheres)
    }

    static func formatScopeSummary(accessMode: String, spheres: [String]) -> String {
        let modeLabel = accessMode == "read" ? "Read-only" : "Read & write"
        return "\(modeLabel) · \(formatSphereSummary(spheres))"
    }

    static func formatSphereSummary(_ spheres: [String]) -> String {
        let cleaned = spheres.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        if cleaned.isEmpty || cleaned.contains("all") {
            return "All"
        }
        return cleaned.count == 1 ? "1 space" : "\(cleaned.count) spaces"
    }

    static func formatHeaderSubtitle(lastMessage: String, workspaceTitle: String) -> String {
        let trimmedMessage = lastMessage.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedWorkspace = workspaceTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedWorkspace.isEmpty {
            let prefix = "\(trimmedWorkspace) · "
            if trimmedMessage.hasPrefix(prefix) {
                let rest = String(trimmedMessage.dropFirst(prefix.count))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !rest.isEmpty { return rest }
            }
        }
        return trimmedMessage
    }

    static func displaySphereLabel(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.lowercased().hasPrefix("project:") {
            let rest = String(trimmed.dropFirst("project:".count))
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !rest.isEmpty { return rest }
        }
        return trimmed
    }

    static func prioritizedLocalAgents(
        _ agents: [LocalAgentEntry],
        activeSessions: [ActiveSessionEntry]
    ) -> [LocalAgentEntry] {
        let activeRuntimes = Set(
            activeSessions
                .filter { $0.lastEvent != "CloudMcpContact" }
                .map { $0.runtime.lowercased() }
        )
        func isActive(_ agent: LocalAgentEntry) -> Bool {
            let h = agent.harness.lowercased()
            if activeRuntimes.contains(h) { return true }
            if h == "antigravity" && activeRuntimes.contains("agy") { return true }
            if h == "agy" && activeRuntimes.contains("antigravity") { return true }
            if h == "claude-code" && activeRuntimes.contains("claude") { return true }
            if h == "claude" && activeRuntimes.contains("claude-code") { return true }
            return false
        }
        let withSessions = agents.filter(isActive)
        let activeIds = Set(withSessions.map(\.id))
        let connectedRest = agents.filter { !activeIds.contains($0.id) && $0.connected }
        let disconnectedRest = agents.filter { !activeIds.contains($0.id) && !$0.connected }
        return withSessions + connectedRest + disconnectedRest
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
        "t3-code": "t3code",
        "t3code": "t3code",
        "t3": "t3code",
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
            if slug.hasPrefix("t3-code") || slug.hasPrefix("t3code") || slug == "t3" { return "t3code" }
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
            EdithBrand.srgb(EdithBrand.surfaceHex.dark).setFill()
            badgePath.fill()
            EdithBrand.srgb(EdithBrand.hairlineHex.dark).setStroke()
        } else {
            EdithBrand.srgb(EdithBrand.raisedHex.light).setFill()
            badgePath.fill()
            EdithBrand.srgb(EdithBrand.hairlineHex.light).setStroke()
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
            (isDarkMode ? EdithBrand.srgb(EdithBrand.inkHex.dark) : EdithBrand.srgb(EdithBrand.inkHex.light)).set()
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
    @Environment(\.edithRenderContext) private var renderContext
    @State private var pulsing = false

    private var shouldAnimate: Bool {
        active && !reduceMotion && !renderContext.frozen
    }

    var body: some View {
        ZStack {
            if shouldAnimate {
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
            if shouldAnimate {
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
    @Environment(\.edithRenderContext) private var renderContext
    @State private var animating = false

    private var isStatic: Bool {
        reduceMotion || renderContext.frozen
    }

    var body: some View {
        HStack(alignment: .bottom, spacing: 1.5) {
            bar(minScale: 0.32, maxScale: 0.96, restScale: 0.45, duration: 0.68, delay: 0.0)
            bar(minScale: 0.46, maxScale: 1.00, restScale: 0.82, duration: 0.54, delay: 0.16)
            bar(minScale: 0.28, maxScale: 0.88, restScale: 0.58, duration: 0.76, delay: 0.31)
        }
        .frame(height: height)
        .onAppear {
            if !isStatic {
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
            .scaleEffect(y: isStatic ? restScale : (animating ? maxScale : minScale), anchor: .bottom)
            .animation(
                isStatic
                    ? nil
                    : .easeInOut(duration: duration).repeatForever(autoreverses: true).delay(delay),
                value: animating
            )
    }
}

private struct LiveSignalBadge: View {
    var text: String = "Working"
    var color: Color = Brand.accent
    @Environment(\.displayScale) private var scale

    var body: some View {
        HStack(spacing: EdithTokens.Space.xs) {
            LiveWaveformBars(color: color, height: 8)
            Text(text)
                .font(EdithTokens.Typography.compact)
                .foregroundStyle(color)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .frame(minHeight: 22)
        .background(color.opacity(0.11), in: Capsule())
        .overlay(
            Capsule()
                .strokeBorder(color.opacity(0.32), lineWidth: 1 / max(1, scale))
        )
        .fixedSize()
    }
}

struct ProviderLogoMark: View {
    let harness: String?
    let label: String?
    var size: CGFloat = 24
    var isLive: Bool = false
    var isMuted: Bool = false
    var fallbackSymbol: String = "cpu"
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.edithRenderContext) private var renderContext
    @Environment(\.displayScale) private var scale
    @State private var pulseActive = false

    private var shouldPulse: Bool {
        isLive && !reduceMotion && !renderContext.frozen
    }

    private var resolvedFallbackSymbol: String {
        if fallbackSymbol != "cpu" { return fallbackSymbol }
        let key = (harness ?? label ?? "").lowercased()
        if key.contains("t3-code") || key.contains("t3code") || key == "t3" || key.contains("t3 code") {
            return "curlybraces"
        }
        if key.contains("claude-desktop") || key.contains("chatgpt") || key.contains("openai") || key.contains("grok") || key.contains("openclaw") || key.contains("hermes") {
            return "sparkles"
        }
        if key.contains("claude") || key.contains("codex") || key.contains("opencode") || key.contains("aider") {
            return "terminal"
        }
        if key.contains("cursor") || key.contains("vscode") || key.contains("windsurf") || key.contains("zed") {
            return "curlybraces"
        }
        if key.contains("web") {
            return "globe"
        }
        return fallbackSymbol
    }

    var body: some View {
        let asset = renderContext.frozen ? nil : BrandLogoStore.shared.asset(harness: harness, label: label)
        let cornerRadius = EdithTokens.Radius.chip
        let iconSize = size * 0.64
        let dotSize = max(6.5, size * 0.29)
        let hairline = 1 / max(1, scale)

        ZStack {
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .fill(EdithBrand.raised)
                .overlay(
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .strokeBorder(
                            isLive ? EdithBrand.accent.opacity(0.55) : EdithBrand.hairline,
                            lineWidth: hairline
                        )
                )

            if let asset {
                Image(nsImage: asset.image)
                    .resizable()
                    .renderingMode(asset.isMono ? .template : .original)
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fit)
                    .frame(width: iconSize, height: iconSize)
                    .foregroundStyle(isMuted ? EdithBrand.muted : EdithBrand.ink)
                    .opacity(isMuted && !asset.isMono ? 0.68 : 1.0)
            } else {
                Image(systemName: resolvedFallbackSymbol)
                    .font(.system(size: max(10, size * 0.44), weight: .medium))
                    .foregroundStyle(isLive ? EdithBrand.accent : (isMuted ? EdithBrand.muted : EdithBrand.ink))
            }
        }
        .frame(width: size, height: size)
        .overlay(alignment: .bottomTrailing) {
            if isLive {
                ZStack {
                    if shouldPulse {
                        Circle()
                            .fill(EdithBrand.accent)
                            .frame(width: dotSize, height: dotSize)
                            .scaleEffect(pulseActive ? 2.3 : 1.0)
                            .opacity(pulseActive ? 0.0 : 0.6)
                            .animation(
                                .easeOut(duration: 1.85).repeatForever(autoreverses: false),
                                value: pulseActive
                            )
                    }
                    Circle()
                        .fill(EdithBrand.accent)
                        .frame(width: dotSize, height: dotSize)
                        .overlay(
                            Circle()
                                .strokeBorder(EdithBrand.surface, lineWidth: 1.5)
                        )
                }
                .offset(x: 2.5, y: 2.5)
                .onAppear {
                    if shouldPulse {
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

struct ActiveSessionCard: View {
    let session: ActiveSessionEntry
    let steerOpen: Bool
    var feedOpen: Bool = false
    @Binding var noteText: String
    let saveRule: Bool
    let isBusy: Bool
    var siblingCount: Int = 0
    var isGroupExpanded: Bool = false
    var onToggleGroup: () -> Void = {}
    var onDismiss: () -> Void = {}
    let onFocus: () -> Void
    var onToggleFeed: () -> Void = {}
    let onToggleSteer: () -> Void
    let onToggleSaveRule: () -> Void
    let onSendSteer: () -> Void
    @Environment(\.edithRenderContext) private var renderContext
    @Environment(\.displayScale) private var scale
    @State private var hovered = false

    private var state: SessionPresenceState {
        session.presenceState(now: renderContext.currentDate)
    }

    @ViewBuilder
    private var stateBadge: some View {
        switch state {
        case .working:
            LiveSignalBadge(text: "Working", color: EdithBrand.accent)
        case .blocked:
            EdithPill("Blocked", tone: .warning, shape: .capsule, showDot: true)
        case .waiting:
            EdithPill("Waiting for you", tone: .warning, shape: .capsule, showDot: true)
        case .recentContact:
            EdithPill("Observed · Recent contact", tone: .observed, shape: .chip)
        case .staleWorking:
            EdithPill("Updates quiet", tone: .neutral, shape: .capsule, showDot: true)
        case .unverified:
            EdithPill("Unverified", tone: .unverified, shape: .chip)
        }
    }

    static func formatMetaLine(session: ActiveSessionEntry, now: Date) -> String {
        let state = session.presenceState(now: now)
        let selfLabel = session.label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var seen = Set<String>()
        var parts: [String] = []

        func appendUnique(_ raw: String?) {
            guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                return
            }
            let lower = trimmed.lowercased()
            if !selfLabel.isEmpty && lower == selfLabel { return }
            if state == .working && lower == "running" { return }
            if seen.insert(lower).inserted {
                parts.append(trimmed)
            }
        }

        if state != .recentContact {
            appendUnique(session.repoName)
        }
        appendUnique(session.hostAppLabel)
        if let subCount = session.subagentCount, subCount > 0 {
            appendUnique("\(subCount) subagent\(subCount == 1 ? "" : "s")")
        }
        if state == .working {
            appendUnique(session.recentTools.last)
        }
        appendUnique(session.relativeLastSeen(now: now))
        return parts.joined(separator: " · ")
    }

    private var metaLine: String {
        Self.formatMetaLine(session: session, now: renderContext.currentDate)
    }

    private var cardTone: EdithCard<AnyView>.Tone {
        if state == .blocked || state == .waiting { return .warning }
        if steerOpen { return .accent }
        return .neutral
    }

    var body: some View {
        let isAttentionState = state == .waiting || state == .blocked
        let focusTarget = session.hostAppLabel ?? session.label
        let hairline = 1 / max(1, scale)

        EdithCard(
            fill: hovered ? .raised : .surface,
            tone: state == .blocked || state == .waiting ? .warning : (steerOpen ? .accent : .neutral),
            padding: EdithTokens.Space.md,
            spacing: EdithTokens.Space.sm
        ) {
            HStack(alignment: .top, spacing: EdithTokens.Space.sm) {
                Button(action: onFocus) {
                    HStack(alignment: .top, spacing: EdithTokens.Space.sm) {
                        ProviderLogoMark(
                            harness: session.runtime,
                            label: session.label,
                            size: EdithTokens.Size.mark,
                            isLive: false,
                            fallbackSymbol: state == .recentContact ? "globe" : "terminal"
                        )
                        VStack(alignment: .leading, spacing: EdithTokens.Space.xs) {
                            Text(session.label)
                                .font(EdithTokens.Typography.bodyMedium)
                                .foregroundStyle(EdithBrand.ink)
                                .lineLimit(1)
                            stateBadge
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Open in \(focusTarget)")

                HStack(spacing: EdithTokens.Space.xs) {
                    if let feed = session.recentFeed, !feed.isEmpty {
                        Button(feedOpen ? "Hide" : "Feed", action: onToggleFeed)
                            .buttonStyle(EdithQuietButtonStyle(size: .compact, active: feedOpen))
                            .help(feedOpen ? "Hide live feed" : "Show live feed for \(session.label)")
                            .accessibilityLabel(feedOpen ? "Hide live feed for \(session.label)" : "Show live feed for \(session.label)")
                    }
                    if state != .recentContact {
                        Button(steerOpen ? "Close" : "Steer", action: onToggleSteer)
                            .buttonStyle(EdithQuietButtonStyle(size: .compact, active: steerOpen))
                            .help(steerOpen ? "Close steering input" : "Steer \(session.label)")
                            .accessibilityLabel(steerOpen ? "Close steering for \(session.label)" : "Steer \(session.label)")
                    }
                    Button(action: onDismiss) {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .buttonStyle(EdithIconButtonStyle(size: EdithTokens.Size.compactControl, radius: EdithTokens.Radius.chip, quiet: true))
                    .help("Dismiss session")
                    .accessibilityLabel("Dismiss \(session.label) session")
                }
            }

            if session.liveActivity?.isWorking == true || (state == .working && session.latestFeedText != nil) {
                HStack(spacing: EdithTokens.Space.xs) {
                    EdithPixelLoader(
                        variant: session.liveActivity?.phase == "running_tool" ? .drive : .dots,
                        size: 12,
                        label: MarkdownFormatter.stripSyntax(session.liveActivity?.displayLabel ?? "Working"),
                        fixedPhase: renderContext.frozen ? 0.35 : nil,
                        tint: EdithBrand.accent
                    )
                    Text(MarkdownFormatter.stripSyntax(session.liveActivity?.displayLabel ?? session.latestFeedText ?? "Working…"))
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.ink)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, EdithTokens.Space.sm)
                .padding(.vertical, 5)
                .background(
                    EdithBrand.accentTint,
                    in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                )
            } else if let latest = session.latestFeedText, !feedOpen {
                Text(MarkdownFormatter.stripSyntax(latest))
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }

            if feedOpen, let feed = session.recentFeed, !feed.isEmpty {
                VStack(alignment: .leading, spacing: EdithTokens.Space.xs) {
                    ForEach(feed.suffix(5)) { line in
                        HStack(alignment: .top, spacing: EdithTokens.Space.xs) {
                            Image(systemName: Self.feedRoleSymbol(line.role))
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(line.role == "tool_use" ? EdithBrand.warning : EdithBrand.accent)
                                .frame(width: 12, height: 12)
                                .padding(.top, 2)
                            VStack(alignment: .leading, spacing: 1) {
                                HStack(spacing: EdithTokens.Space.xs) {
                                    if let title = line.title, !title.isEmpty {
                                        Text(title)
                                            .font(EdithTokens.Typography.compact)
                                            .foregroundStyle(EdithBrand.muted)
                                            .lineLimit(1)
                                    }
                                    Spacer(minLength: 0)
                                    Text(Self.compactRelativeTime(timestampMs: line.timestampMs, now: renderContext.now ?? Date()))
                                        .font(EdithTokens.Typography.compact)
                                        .foregroundStyle(EdithBrand.muted)
                                        .monospacedDigit()
                                }
                                Text(MarkdownFormatter.stripSyntax(line.text))
                                    .font(EdithTokens.Typography.metadata)
                                    .foregroundStyle(EdithBrand.ink)
                                    .lineLimit(2)
                                    .truncationMode(.tail)
                            }
                            Spacer(minLength: 0)
                        }
                    }
                }
                .padding(EdithTokens.Space.sm)
                .background(
                    EdithBrand.raised,
                    in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                        .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                )
            }

            if !metaLine.isEmpty {
                Text(metaLine)
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }

            if siblingCount > 0 {
                Button(action: onToggleGroup) {
                    HStack(spacing: EdithTokens.Space.xs) {
                        Image(systemName: isGroupExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 8.5, weight: .semibold))
                        Text(isGroupExpanded ? "Hide \(siblingCount)" : "+\(siblingCount) more in \(session.repoName)")
                    }
                }
                .buttonStyle(EdithQuietButtonStyle(size: .compact))
            }

            if isAttentionState, let summary = session.lastSummary, !summary.isEmpty {
                Button(action: onFocus) {
                    HStack(alignment: .top, spacing: EdithTokens.Space.sm) {
                        Text(MarkdownFormatter.stripSyntax(summary))
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.ink)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if let host = session.hostAppLabel, !host.isEmpty {
                            Text("Open in \(host)")
                                .font(EdithTokens.Typography.compact)
                                .foregroundStyle(EdithBrand.warning)
                                .fixedSize()
                        }
                    }
                    .padding(EdithTokens.Space.sm)
                    .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                            .strokeBorder(EdithBrand.warning.opacity(0.28), lineWidth: hairline)
                    )
                }
                .buttonStyle(.plain)
                .help("Open in \(focusTarget)")
            }

            if steerOpen {
                HStack(spacing: EdithTokens.Space.xs) {
                    EdithTextField(
                        placeholder: "Steer \(session.label)…",
                        text: $noteText,
                        minHeight: EdithTokens.Size.compactControl,
                        radius: EdithTokens.Radius.chip
                    ) {
                        onSendSteer()
                    }

                    Button("Send", action: onSendSteer)
                        .buttonStyle(EdithPrimaryButtonStyle(size: .compact, isLoading: isBusy, loadingVariant: .dots))
                        .disabled(noteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isBusy)
                }

                Toggle(isOn: Binding(get: { saveRule }, set: { _ in onToggleSaveRule() })) {
                    Text("Save as a \(session.repoName) convention in memory")
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)
                }
                .toggleStyle(.checkbox)
                .controlSize(.small)
            }
        }
        .onHover { hovered = $0 }
    }

    static func feedRoleSymbol(_ role: String) -> String {
        switch role.lowercased() {
        case "tool_use":
            return "terminal"
        case "thinking":
            return "brain"
        default:
            return "sparkles"
        }
    }

    static func compactRelativeTime(timestampMs: Int64, now: Date) -> String {
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let deltaSec = max(0, (nowMs - timestampMs) / 1000)
        if deltaSec < 15 { return "Now" }
        if deltaSec < 60 { return "\(deltaSec)s" }
        let mins = deltaSec / 60
        if mins < 60 { return "\(mins)m" }
        let hrs = mins / 60
        return "\(hrs)h"
    }
}

enum MarkdownFormatter {
    static func attributed(_ raw: String, codeColor: Color = EdithBrand.accent) -> AttributedString {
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
                if var intent = run.inlinePresentationIntent {
                    if intent.contains(.emphasized) {
                        intent.remove(.emphasized)
                        parsed[run.range].inlinePresentationIntent = intent.isEmpty ? nil : intent
                    }
                    if intent.contains(.code) {
                        parsed[run.range].foregroundColor = codeColor
                        parsed[run.range].backgroundColor = EdithBrand.raised
                    }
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

    var body: some View {
        Button(action: action) {
            HStack(spacing: EdithTokens.Space.xs) {
                if let icon = systemImage {
                    Image(systemName: icon)
                        .font(.system(size: 10, weight: .medium))
                }
                Text(title)
            }
        }
        .buttonStyle(EdithQuietButtonStyle(size: .compact, active: active))
    }
}

private struct NativeOptionRowButton: View {
    let option: NativeOptionEntry
    let index: Int
    let action: () -> Void
    @Environment(\.displayScale) private var scale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.edithRenderContext) private var renderContext
    @State private var hovered = false

    private var tone: String { option.tone ?? "secondary" }

    var body: some View {
        let hairline = 1 / max(1, scale)
        Button(action: action) {
            HStack(alignment: .center, spacing: EdithTokens.Space.sm) {
                Text("\(index + 1)")
                    .font(EdithTokens.Typography.count)
                    .foregroundStyle(keycapForeground)
                    .frame(width: 18, height: 18)
                    .background(keycapBackground, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                            .strokeBorder(keycapBorder, lineWidth: hairline)
                    )

                VStack(alignment: .leading, spacing: 1) {
                    Text(option.label)
                        .font(tone == "primary" ? EdithTokens.Typography.actionStrong : EdithTokens.Typography.action)
                        .foregroundStyle(labelColor)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                        .multilineTextAlignment(.leading)

                    if let desc = option.description, !desc.isEmpty, tone == "secondary" {
                        Text(desc)
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.muted)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }

                Spacer(minLength: EdithTokens.Space.xs)

                if let desc = option.description, !desc.isEmpty, tone == "primary" || tone == "danger" {
                    Text(desc)
                        .font(EdithTokens.Typography.compact)
                        .foregroundStyle(tone == "primary" ? EdithBrand.accentText : EdithBrand.danger)
                        .lineLimit(1)
                }

                Image(systemName: "chevron.right")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(chevronColor)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
            .background(backgroundFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(borderColor, lineWidth: hairline)
            )
            .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
    }

    private var labelColor: Color {
        switch tone {
        case "primary": return EdithBrand.accentText
        case "danger": return EdithBrand.danger
        default: return EdithBrand.ink
        }
    }

    private var keycapForeground: Color {
        switch tone {
        case "primary": return EdithBrand.accentInk
        case "danger": return EdithBrand.danger
        default: return EdithBrand.muted
        }
    }

    private var keycapBackground: Color {
        switch tone {
        case "primary": return EdithBrand.accent
        case "danger": return EdithBrand.dangerTint
        default: return EdithBrand.surface
        }
    }

    private var keycapBorder: Color {
        switch tone {
        case "primary": return EdithBrand.accent
        case "danger": return EdithBrand.danger.opacity(0.35)
        default: return EdithBrand.hairlineStrong
        }
    }

    private var chevronColor: Color {
        switch tone {
        case "primary": return EdithBrand.accentText.opacity(hovered ? 1 : 0.75)
        case "danger": return EdithBrand.danger.opacity(hovered ? 1 : 0.7)
        default: return EdithBrand.muted.opacity(hovered ? 0.9 : 0.55)
        }
    }

    private var backgroundFill: Color {
        switch tone {
        case "primary":
            return hovered ? EdithBrand.accentTint.opacity(1.0) : EdithBrand.accentTint.opacity(0.75)
        case "danger":
            return hovered ? EdithBrand.dangerHover : EdithBrand.dangerTint.opacity(0.65)
        default:
            return hovered ? EdithBrand.hoverSurface : EdithBrand.raised
        }
    }

    private var borderColor: Color {
        switch tone {
        case "primary":
            return EdithBrand.accent.opacity(hovered ? 0.65 : 0.40)
        case "danger":
            return EdithBrand.danger.opacity(hovered ? 0.55 : 0.30)
        default:
            return hovered ? EdithBrand.hoverBorder : EdithBrand.hairline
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
    @Environment(\.edithRenderContext) private var renderContext
    @Environment(\.displayScale) private var scale
    @State private var showContextDisclosure = false

    private var hasSteer: Bool {
        !steerNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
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
        let hairline = 1 / max(1, scale)
        let now = renderContext.currentDate

        EdithCard(
            fill: .surface,
            tone: item.isQuestion ? .accent : .warning,
            padding: EdithTokens.Space.md,
            spacing: EdithTokens.Space.sm
        ) {
            // Header: Static provider logo + Agent identity + static Waiting pill
            HStack(alignment: .top, spacing: EdithTokens.Space.sm) {
                ProviderLogoMark(
                    harness: item.harness,
                    label: item.agentLabel,
                    size: EdithTokens.Size.mark,
                    isLive: false,
                    fallbackSymbol: item.isQuestion ? "bubble.left.and.text.bubble.right" : "terminal"
                )

                VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                    HStack(spacing: EdithTokens.Space.xs) {
                        Text(item.agentLabel ?? item.harness ?? "Agent")
                            .font(EdithTokens.Typography.bodyMedium)
                            .foregroundStyle(EdithBrand.ink)
                            .lineLimit(1)
                        EdithPill(
                            item.isTerminalConfirmation ? "Approval" : (item.isQuestion ? "Waiting" : "Approval"),
                            tone: (item.isQuestion && !item.isTerminalConfirmation) ? .accent : .warning,
                            shape: .capsule,
                            systemImage: (item.isQuestion && !item.isTerminalConfirmation) ? "clock" : "exclamationmark.shield"
                        )
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: EdithTokens.Space.xs) {
                    if let age = item.relativeAge(now: now) {
                        Text(age)
                            .font(EdithTokens.Typography.count)
                            .foregroundStyle(EdithBrand.muted)
                    }
                    if item.isQuestion {
                        Button {
                            onResolve("dismiss")
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 10, weight: .semibold))
                        }
                        .buttonStyle(EdithIconButtonStyle(size: EdithTokens.Size.compactControl, radius: EdithTokens.Radius.chip, quiet: true))
                        .help("Dismiss alert")
                        .accessibilityLabel("Dismiss alert")
                    } else if item.isPermission {
                        Button(action: onFocusOnly) {
                            Image(systemName: "arrow.up.forward.app")
                                .font(.system(size: 11, weight: .medium))
                        }
                        .buttonStyle(EdithIconButtonStyle(size: EdithTokens.Size.compactControl, radius: EdithTokens.Radius.chip, quiet: true))
                        .help("Open \(item.agentLabel ?? "agent")")
                        .accessibilityLabel("Open \(item.agentLabel ?? "agent")")
                    }
                }
            }

            if !subtitleMeta.isEmpty {
                Text(subtitleMeta)
                    .font(EdithTokens.Typography.code)
                    .foregroundStyle(EdithBrand.muted)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }

            // Body: Editorial prose for questions; full selectable command for permissions and terminal confirmations
            if item.isQuestion {
                VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
                    if let cmd = item.cleanCommandText {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text("$")
                                .font(EdithTokens.Typography.codeMedium)
                                .foregroundStyle(EdithBrand.accentText)
                            Text(cmd)
                                .font(EdithTokens.Typography.codeMedium)
                                .foregroundStyle(EdithBrand.ink)
                                .lineSpacing(2)
                                .lineLimit(5)
                                .fixedSize(horizontal: false, vertical: true)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .padding(EdithTokens.Space.sm)
                        .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                                .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                        )
                        if let note = item.cleanedContextNote, !note.isEmpty {
                            Text(note)
                                .font(EdithTokens.Typography.metadata)
                                .foregroundStyle(EdithBrand.muted)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    } else {
                        Text(MarkdownFormatter.attributed(item.subtitle))
                            .font(EdithTokens.Typography.body)
                            .foregroundStyle(EdithBrand.ink)
                            .lineSpacing(2.5)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    if !item.displayNativeOptions.isEmpty {
                        VStack(spacing: EdithTokens.Space.xs) {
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
                }
            } else {
                VStack(alignment: .leading, spacing: EdithTokens.Space.xs) {
                    if let tool = item.tool, !tool.isEmpty {
                        Text(tool)
                            .font(EdithTokens.Typography.compact)
                            .foregroundStyle(EdithBrand.muted)
                    }
                    Text(item.command ?? item.subtitle)
                        .font(EdithTokens.Typography.codeMedium)
                        .foregroundStyle(EdithBrand.ink)
                        .lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(EdithTokens.Space.sm)
                        .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                                .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                        )
                }
            }

            if ((item.cleanedContextNote?.isEmpty == false && item.cleanCommandText == nil) || !item.effectiveRecentTools.isEmpty) {
                DisclosureGroup("Recent tools and context", isExpanded: $showContextDisclosure) {
                    VStack(alignment: .leading, spacing: EdithTokens.Space.xs) {
                        if let note = item.cleanedContextNote, !note.isEmpty {
                            Text(MarkdownFormatter.attributed(note, codeColor: EdithBrand.muted))
                                .font(EdithTokens.Typography.metadata)
                                .foregroundStyle(EdithBrand.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if !item.effectiveRecentTools.isEmpty {
                            Text(item.effectiveRecentTools.prefix(5).joined(separator: " · "))
                                .font(EdithTokens.Typography.code)
                                .foregroundStyle(EdithBrand.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.top, EdithTokens.Space.xs)
                }
                .font(EdithTokens.Typography.metadata)
                .foregroundStyle(EdithBrand.muted)
            }

            if steerOpen {
                VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
                    EdithTextField(
                        placeholder: item.isQuestion ? "Reply…" : "Optional steering note…",
                        text: $steerNote
                    ) {
                        // Return submits non-empty answers ONLY for questions; never decides permissions.
                        if item.isQuestion && hasSteer {
                            onResolve("steer")
                        }
                    }

                    Toggle(isOn: Binding(get: { saveRule }, set: { _ in onToggleSaveRule() })) {
                        Text("Save note to project memory")
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.muted)
                    }
                    .toggleStyle(.checkbox)
                    .controlSize(.small)
                }
            }

            // Footer: Explicit named decisions for permissions; reply or open-and-dismiss for questions
            Group {
                if item.isQuestion {
                    HStack(spacing: EdithTokens.Space.sm) {
                        if hasSteer && !item.isTerminalConfirmation {
                            Button("Send reply") {
                                onResolve("steer")
                            }
                            .buttonStyle(EdithPrimaryButtonStyle(size: .compact))
                        } else {
                            Button("Open \(item.hostAppLabel ?? item.agentLabel ?? "Agent") and dismiss", action: onGoToAgent)
                                .buttonStyle(EdithPrimaryButtonStyle(size: .compact))
                        }

                        Spacer(minLength: EdithTokens.Space.xs)

                        if !item.isTerminalConfirmation {
                            QuietActionButton(
                                title: steerOpen ? "Hide" : "Reply",
                                systemImage: "arrow.triangle.turn.up.right.diamond",
                                active: steerOpen,
                                action: onToggleSteer
                            )
                        }
                        QuietActionButton(
                            title: "Details",
                            action: onOpenDetails
                        )
                    }
                } else if item.isPermission && !hasSteer {
                    VStack(spacing: EdithTokens.Space.sm) {
                        VStack(spacing: EdithTokens.Space.xs) {
                            ForEach(Array(item.displayNativeOptions.prefix(6).enumerated()), id: \.element.id) { idx, opt in
                                NativeOptionRowButton(option: opt, index: idx) {
                                    onSelectNativeOption(opt)
                                }
                            }
                        }

                        HStack(spacing: EdithTokens.Space.sm) {
                            QuietActionButton(
                                title: "Open \(item.hostAppLabel ?? "agent")",
                                systemImage: "arrow.up.forward.app",
                                action: onFocusOnly
                            )
                            Spacer(minLength: EdithTokens.Space.xs)
                            QuietActionButton(
                                title: steerOpen ? "Hide" : "Add a note",
                                systemImage: "arrow.triangle.turn.up.right.diamond",
                                active: steerOpen,
                                action: onToggleSteer
                            )
                        }
                    }
                } else {
                    HStack(spacing: EdithTokens.Space.sm) {
                        Button(hasSteer ? "Approve with note" : "Approve") {
                            onResolve("approve")
                        }
                        .buttonStyle(EdithPrimaryButtonStyle(size: .compact))

                        Button(item.isPermission ? (hasSteer ? "Deny with note" : "Deny") : "Reject") {
                            onResolve(item.isPermission ? "deny" : "reject")
                        }
                        .buttonStyle(EdithDangerButtonStyle(size: .compact))

                        Spacer(minLength: EdithTokens.Space.xs)

                        if item.isPermission {
                            QuietActionButton(
                                title: steerOpen ? "Hide" : "Note",
                                active: steerOpen,
                                action: onToggleSteer
                            )
                        }
                    }
                }
            }
            .disabled(isBusy)
        }
    }
}

struct HostPill: View {
    let title: String
    let selected: Bool
    let action: () -> Void
    @Environment(\.displayScale) private var scale

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(selected ? EdithTokens.Typography.compact : EdithTokens.Typography.metadata)
                .foregroundStyle(selected ? EdithBrand.ink : EdithBrand.muted)
                .padding(.horizontal, EdithTokens.Space.sm)
                .frame(maxWidth: .infinity, minHeight: EdithTokens.Size.compactControl)
                .background(selected ? EdithBrand.surface : .clear, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
                .overlay {
                    if selected {
                        RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                            .strokeBorder(EdithBrand.hairline, lineWidth: 1 / max(1, scale))
                    }
                }
                .contentShape(RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

private struct SphereToggleChip: View {
    let label: String
    let selected: Bool
    let action: () -> Void
    @Environment(\.displayScale) private var scale

    var body: some View {
        Button(action: action) {
            HStack(spacing: EdithTokens.Space.xs) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 10, weight: .medium))
                Text(label)
                    .lineLimit(1)
            }
            .font(EdithTokens.Typography.compact)
            .foregroundStyle(selected ? EdithBrand.accentText : EdithBrand.muted)
            .padding(.horizontal, EdithTokens.Space.sm)
            .frame(minHeight: EdithTokens.Size.compactControl)
            .background(selected ? EdithBrand.accentTint : EdithBrand.surface, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                    .strokeBorder(selected ? EdithBrand.accent.opacity(0.35) : EdithBrand.hairline, lineWidth: 1 / max(1, scale))
            )
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

private struct QuickLinkButton: View {
    let title: String
    let systemImage: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: EdithTokens.Space.sm) {
                Image(systemName: systemImage)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(EdithBrand.accent)
                    .frame(width: 16, alignment: .center)
                Text(title)
                    .font(EdithTokens.Typography.action)
                    .foregroundStyle(EdithBrand.ink)
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(EdithSecondaryButtonStyle(size: .regular, fullWidth: true))
    }
}

enum NativeMenuEntry {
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

struct NativeMenuButton<Label: View>: View {
    let entries: () -> [NativeMenuEntry]
    @ViewBuilder let label: () -> Label
    @Environment(\.edithRenderContext) private var renderContext
    @State private var anchorView: NSView?

    var body: some View {
        Button {
            showMenu()
        } label: {
            label()
        }
        .buttonStyle(.plain)
        .background {
            if !renderContext.frozen {
                MenuAnchorRepresentable(viewRef: $anchorView)
            }
        }
    }

    @MainActor
    private func showMenu() {
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.appearance = anchorView?.effectiveAppearance ?? NSApp?.effectiveAppearance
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
    @Environment(\.displayScale) private var scale
    @State private var showDiagnostics = false

    private var isFailed: Bool {
        if case .failed = phase { return true }
        return false
    }

    var body: some View {
        let hairline = 1 / max(1, scale)
        EdithCard(
            fill: .surface,
            tone: isFailed ? .warning : (phase.isActive ? .accent : .neutral),
            padding: EdithTokens.Space.lg,
            spacing: EdithTokens.Space.md
        ) {
            VStack(spacing: EdithTokens.Space.md) {
                if phase.isActive {
                    EdithPixelLoader(
                        variant: .drive,
                        size: 24,
                        label: phase.headline
                    )
                    .frame(height: 36)
                } else {
                    ZStack {
                        RoundedRectangle(cornerRadius: EdithTokens.Radius.card, style: .continuous)
                            .fill(isFailed ? EdithBrand.warningTint : EdithBrand.raised)
                            .frame(width: 44, height: 44)
                            .overlay(
                                RoundedRectangle(cornerRadius: EdithTokens.Radius.card, style: .continuous)
                                    .strokeBorder(isFailed ? EdithBrand.warning.opacity(0.38) : EdithBrand.hairline, lineWidth: hairline)
                            )
                        if isFailed {
                            Image(systemName: "exclamationmark.triangle")
                                .font(.system(size: 18, weight: .semibold))
                                .foregroundStyle(EdithBrand.warning)
                        } else {
                            EdithMarkShape()
                                .fill(EdithBrand.muted, style: FillStyle(eoFill: true))
                                .frame(width: 22, height: 22)
                        }
                    }
                }

                VStack(spacing: EdithTokens.Space.xs) {
                    Text(phase.headline)
                        .font(EdithTokens.Typography.title)
                        .foregroundStyle(EdithBrand.ink)
                        .multilineTextAlignment(.center)

                    if case .failed(let reason) = phase {
                        Text(reason)
                            .font(EdithTokens.Typography.body)
                            .foregroundStyle(EdithBrand.warning)
                            .multilineTextAlignment(.center)
                            .fixedSize(horizontal: false, vertical: true)
                    } else if !phase.isActive {
                        Text("Start Edith on this Mac to detect AI apps and live sessions.")
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.muted)
                            .multilineTextAlignment(.center)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity)

                if case .failed = phase {
                    DisclosureGroup("Diagnostic details", isExpanded: $showDiagnostics) {
                        Text("Support logs folder: ~/.local/share/engram/")
                            .font(EdithTokens.Typography.code)
                            .foregroundStyle(EdithBrand.muted)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, EdithTokens.Space.xs)
                    }
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                }

                if phase.isActive {
                    Button("Cancel", action: onCancel)
                        .buttonStyle(EdithQuietButtonStyle(size: .regular))
                } else {
                    Button(isFailed ? "Retry starting Edith" : "Start Edith", action: onStart)
                        .buttonStyle(EdithPrimaryButtonStyle(fullWidth: true))
                }
            }
            .frame(maxWidth: .infinity)
        }
    }
}

private func shortProjectLabel(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
        return nil
    }
    let parts = trimmed.split(separator: "/").map(String.init).filter { !$0.isEmpty }
    return parts.last ?? trimmed
}

final class WindowAppearanceSyncView: NSView {
    override var isFlipped: Bool { true }

    var targetAppearance: NSAppearance? {
        didSet {
            scheduleApply()
        }
    }

    private var applyScheduled = false

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        scheduleApply()
    }

    /// Defer window appearance updates off the active SwiftUI layout/mount transaction
    /// and never call synchronous `window.displayIfNeeded()` here — forcing a display pass
    /// mid-mount triggers macOS's `CGDrawingLayer` `isGeometryFlipped` upside-down text bug.
    func scheduleApply() {
        guard !applyScheduled else { return }
        applyScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.applyScheduled = false
            self.applyIfNeeded()
        }
    }

    func applyIfNeeded() {
        guard let window else { return }
        if window.appearance?.name != targetAppearance?.name {
            window.appearance = targetAppearance
            window.contentView?.needsDisplay = true
            window.invalidateShadow()
        }
    }
}

struct WindowAppearanceSync: NSViewRepresentable {
    let appearance: NSAppearance?

    func makeNSView(context: Context) -> WindowAppearanceSyncView {
        let view = WindowAppearanceSyncView()
        view.targetAppearance = appearance
        return view
    }

    func updateNSView(_ nsView: WindowAppearanceSyncView, context: Context) {
        if nsView.targetAppearance?.name != appearance?.name {
            nsView.targetAppearance = appearance
        }
    }
}

final class FirstMouseHostingView<Content: View>: NSHostingView<Content> {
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
    @Published var pendingAlertKeys: Set<String> = []
    @Published var alertErrors: [String: String] = [:]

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
    private var defaultsObserver: NSObjectProtocol?
    private var lastAppliedAppearanceRaw: String?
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
        self.defaultsObserver = NotificationCenter.default.addObserver(
            forName: UserDefaults.didChangeNotification,
            object: UserDefaults.standard,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.syncAppearanceFromDefaultsIfChanged()
            }
        }
    }

    deinit {
        if let observer = defaultsObserver {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    func applyAppearance(_ appearance: AppAppearance) {
        lastAppliedAppearanceRaw = appearance.rawValue
        guard let panel else { return }
        if panel.appearance?.name != appearance.nsAppearance?.name {
            panel.appearance = appearance.nsAppearance
            hostingView?.needsDisplay = true
            panel.contentView?.needsDisplay = true
            panel.invalidateShadow()
        }
    }

    private func syncAppearanceFromDefaultsIfChanged() {
        let raw = UserDefaults.standard.string(forKey: "edith.appearance") ?? AppAppearance.system.rawValue
        guard raw != lastAppliedAppearanceRaw else { return }
        let appearance = AppAppearance(rawValue: raw) ?? .system
        applyAppearance(appearance)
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
        let stale = items.filter { !liveKeys.contains($0.stableAlertKey) && !pendingAlertKeys.contains($0.stableAlertKey) }
        guard !stale.isEmpty else { return }
        for item in stale {
            let key = item.stableAlertKey
            autoHideTimers[key]?.invalidate()
            autoHideTimers.removeValue(forKey: key)
            hoveredKeys.remove(key)
            draftNotes.removeValue(forKey: key)
            selectedOptions.removeValue(forKey: key)
            alertErrors.removeValue(forKey: key)
            if expandedInputKey == key { expandedInputKey = nil }
        }
        items.removeAll { !liveKeys.contains($0.stableAlertKey) && !pendingAlertKeys.contains($0.stableAlertKey) }
        relayout()
    }

    func markPending(alertKey: String) {
        pendingAlertKeys.insert(alertKey)
        alertErrors.removeValue(forKey: alertKey)
        autoHideTimers[alertKey]?.invalidate()
        autoHideTimers.removeValue(forKey: alertKey)
        relayout()
    }

    func restore(item: ApprovalEntry?, alertKey: String, error: String) {
        pendingAlertKeys.remove(alertKey)
        alertErrors[alertKey] = error
        autoHideTimers[alertKey]?.invalidate()
        autoHideTimers.removeValue(forKey: alertKey)
        if let item, !items.contains(where: { $0.stableAlertKey == alertKey }) {
            items.insert(item, at: 0)
        }
        ensurePanel()
        relayout()
    }

    func dismiss(alertKey: String) {
        autoHideTimers[alertKey]?.invalidate()
        autoHideTimers.removeValue(forKey: alertKey)
        hoveredKeys.remove(alertKey)
        draftNotes.removeValue(forKey: alertKey)
        selectedOptions.removeValue(forKey: alertKey)
        pendingAlertKeys.remove(alertKey)
        alertErrors.removeValue(forKey: alertKey)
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
        guard !pendingAlertKeys.contains(key) else { return }
        markPending(alertKey: key)
        onSelectOption(item, option)
    }

    func submitSteer(for item: ApprovalEntry, decision: String) {
        let key = item.stableAlertKey
        guard !pendingAlertKeys.contains(key) else { return }
        let note = (draftNotes[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        switch decision {
        case "approve":
            markPending(alertKey: key)
            onApprove(item, note.isEmpty ? nil : note)
        case "deny":
            markPending(alertKey: key)
            onDeny(item, note.isEmpty ? nil : note)
        default:
            guard !note.isEmpty else { return }
            markPending(alertKey: key)
            onReply(item, note)
        }
    }

    func handleEscape() {
        if let openKey = expandedInputKey {
            toggleInput(for: openKey)
        }
    }

    private func scheduleAutoHide(for item: ApprovalEntry) {
        let key = item.stableAlertKey
        autoHideTimers[key]?.invalidate()
        guard !hoveredKeys.contains(key),
              expandedInputKey != key,
              !pendingPairBusy,
              !pendingAlertKeys.contains(key),
              alertErrors[key] == nil else { return }
        let timeout: TimeInterval = item.isQuestion ? 18 : 28
        autoHideTimers[key] = Timer.scheduledTimer(withTimeInterval: timeout, repeats: false) { [weak self] _ in
            Task { @MainActor in
                self?.dismiss(alertKey: key)
            }
        }
    }

    static var isRunningUnderXCTest: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            || NSClassFromString("XCTestCase") != nil
    }

    var hasVisiblePanelForTesting: Bool { panel != nil }

    private func ensurePanel() {
        guard !Self.isRunningUnderXCTest, panel == nil else { return }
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
        guard !Self.isRunningUnderXCTest, let panel, let host = hostingView else { return }
        if items.isEmpty && pendingPair == nil {
            panel.allowsKeyFocus = false
            panel.orderOut(nil)
            return
        }
        let appearanceRaw = UserDefaults.standard.string(forKey: "edith.appearance") ?? AppAppearance.system.rawValue
        let appearance = AppAppearance(rawValue: appearanceRaw) ?? .system
        applyAppearance(appearance)
        if expandedInputKey == nil {
            host.rootView = AlertHUDStackView(hud: self)
        }
        host.layoutSubtreeIfNeeded()
        let screen = NSScreen.main ?? NSScreen.screens.first
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let maxHeight = min(740, max(220, visible.height - 24))
        let fitted = host.fittingSize
        let height = max(110, min(maxHeight, fitted.height))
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

private struct HUDSurfaceBackdrop: View {
    var cornerRadius: CGFloat = EdithTokens.Radius.card
    var opacity: Double = 0.88
    @Environment(\.edithRenderContext) private var renderContext
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        if renderContext.opaqueMaterials || reduceTransparency {
            EdithBrand.surface
        } else {
            ZStack {
                VisualEffectBlur(material: .hudWindow, blendingMode: .behindWindow, cornerRadius: cornerRadius)
                EdithBrand.surface.opacity(opacity)
            }
        }
    }
}

private struct AlertHUDStackView: View {
    @ObservedObject var hud: AlertHUDController
    @AppStorage("edith.appearance") private var appearanceRaw: String = AppAppearance.system.rawValue
    @Environment(\.edithRenderContext) private var renderContext

    private var appearance: AppAppearance {
        AppAppearance(rawValue: appearanceRaw) ?? .system
    }

    private var effectiveColorScheme: ColorScheme? {
        renderContext.appearance ?? appearance.colorScheme
    }

    var body: some View {
        let visibleItems = Array(hud.items.prefix(hud.pendingPair != nil ? 1 : 2))
        let extraCount = max(0, hud.items.count - visibleItems.count)

        let stack = VStack(alignment: .trailing, spacing: EdithTokens.Space.md) {
            if let pair = hud.pendingPair {
                PairingHUDCardView(hud: hud, permissions: hud.pendingPairPermissions, device: pair)
            }
            ForEach(visibleItems, id: \.stableAlertKey) { item in
                AlertHUDCardView(hud: hud, item: item)
            }
            if extraCount > 0 {
                EdithPill("\(extraCount) more in Edith", tone: .neutral, shape: .capsule, numeric: true)
            }
        }
        .padding(.top, 10)
        .padding(.horizontal, 24)
        .padding(.bottom, 28)
        .frame(width: EdithTokens.Size.hud, alignment: .trailing)

        Group {
            if renderContext.frozen {
                stack
            } else {
                ScrollView(.vertical, showsIndicators: false) {
                    stack
                }
            }
        }
        .preferredColorScheme(effectiveColorScheme)
    }
}

private struct PairingHUDCardView: View {
    @ObservedObject var hud: AlertHUDController
    @ObservedObject var permissions: PendingPairPermissions
    let device: PendingRemoteDevice
    @Environment(\.displayScale) private var scale
    private var busy: Bool { hud.pendingPairBusy || permissions.submitting }

    var body: some View {
        let hairline = 1 / max(1, scale)
        VStack(alignment: .leading, spacing: EdithTokens.Space.md) {
            HStack(alignment: .center, spacing: EdithTokens.Space.sm) {
                ZStack {
                    RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous)
                        .fill(EdithBrand.brandPlate)
                        .overlay(
                            RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous)
                                .strokeBorder(EdithBrand.brandPlateBorder, lineWidth: hairline)
                        )
                    EdithMarkShape()
                        .fill(EdithBrand.brandPlateInk, style: FillStyle(eoFill: true))
                        .frame(width: 18, height: 18)
                }
                .frame(width: EdithTokens.Size.control, height: EdithTokens.Size.control)

                Text("\(device.label) wants to pair")
                    .font(EdithTokens.Typography.title)
                    .foregroundStyle(EdithBrand.ink)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .help(device.label)

                Button {
                    hud.onCancelPair()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                }
                .buttonStyle(EdithIconButtonStyle(size: EdithTokens.Size.control, radius: EdithTokens.Radius.control, quiet: true))
                .disabled(busy)
                .help("Cancel pairing")
                .accessibilityLabel("Cancel pairing")
            }

            Text("Confirm to connect this device to your Edith account.")
                .font(EdithTokens.Typography.body)
                .foregroundStyle(EdithBrand.muted)
                .fixedSize(horizontal: false, vertical: true)

            PendingPairControls(permissions: permissions, isDisabled: busy)

            HStack(spacing: EdithTokens.Space.sm) {
                Button(busy ? "Confirming…" : "Confirm pairing") {
                    hud.onConfirmPair(permissions.selectedCapsMask)
                }
                .buttonStyle(EdithPrimaryButtonStyle(fullWidth: true, isLoading: busy, loadingVariant: .drive))
                .disabled(busy)

                Button("Cancel") {
                    hud.onCancelPair()
                }
                .buttonStyle(EdithSecondaryButtonStyle())
                .disabled(busy)
            }
        }
        .padding(EdithTokens.Space.md)
        .frame(width: EdithTokens.Size.hudCard, alignment: .leading)
        .background(HUDSurfaceBackdrop(cornerRadius: EdithTokens.Radius.card, opacity: 0.90))
        .clipShape(RoundedRectangle(cornerRadius: EdithTokens.Radius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: EdithTokens.Radius.card, style: .continuous)
                .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
        )
        .shadow(color: Color.black.opacity(0.22), radius: 14, x: 0, y: 8)
    }
}

private struct AlertHUDCardView: View {
    @ObservedObject var hud: AlertHUDController
    let item: ApprovalEntry
    @FocusState private var inputFocused: Bool
    @Environment(\.displayScale) private var scale

    private var alertKey: String { item.stableAlertKey }
    private var inputOpen: Bool { hud.expandedInputKey == alertKey }
    private var isPending: Bool { hud.pendingAlertKeys.contains(alertKey) }
    private var inlineError: String? { hud.alertErrors[alertKey] }
    private var trimmedDraft: String {
        (hud.draftNotes[alertKey] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }
    private var who: String {
        let label = item.agentLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !label.isEmpty { return label }
        let harness = item.harness?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return harness.isEmpty ? "Agent" : harness
    }
    private var shortProject: String? { shortProjectLabel(item.project) }
    private var subtitleLine: String {
        let host = item.hostAppLabel.map { " · \($0)" } ?? ""
        if item.isTerminalConfirmation { return "Needs approval\(host)" }
        if item.isQuestion { return "Question\(host)" }
        let tool = item.tool?.trimmingCharacters(in: .whitespacesAndNewlines)
        let verb = (tool.flatMap { $0.isEmpty ? nil : "Approve \($0)" }) ?? "Needs approval"
        return "\(verb)\(host)"
    }

    private var binaryApprovalPair: (approve: NativeOptionEntry, deny: NativeOptionEntry)? {
        guard !item.isQuestion else { return nil }
        let opts = item.displayNativeOptions
        guard opts.count == 2,
              opts[0].decision == "approve",
              opts[1].decision == "deny"
        else {
            return nil
        }
        return (opts[0], opts[1])
    }

    var body: some View {
        let hairline = 1 / max(1, scale)
        let cardRadius: CGFloat = 14
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: EdithTokens.Space.sm) {
                Button {
                    hud.dismiss(alertKey: alertKey)
                    hud.onJump(item)
                } label: {
                    HStack(alignment: .center, spacing: EdithTokens.Space.sm) {
                        ProviderLogoMark(
                            harness: item.harness,
                            label: item.agentLabel,
                            size: EdithTokens.Size.mark,
                            isLive: false,
                            fallbackSymbol: (item.isQuestion && !item.isTerminalConfirmation) ? "bubble.left.and.text.bubble.right" : "terminal"
                        )
                        VStack(alignment: .leading, spacing: 1) {
                            HStack(spacing: 6) {
                                Text(who)
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(EdithBrand.ink)
                                    .lineLimit(1)
                                if let shortProject {
                                    EdithPill(shortProject, tone: .accent, shape: .capsule)
                                }
                            }
                            Text(subtitleLine)
                                .font(EdithTokens.Typography.metadata)
                                .foregroundStyle(EdithBrand.muted)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open \(who)")

                Button {
                    hud.dismiss(alertKey: alertKey)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                }
                .buttonStyle(EdithIconButtonStyle(size: 24, radius: 7, quiet: true))
                .help("Hide popup")
                .accessibilityLabel("Hide popup")
            }

            if item.isQuestion {
                if let cmd = item.cleanCommandText {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text("$")
                            .font(EdithTokens.Typography.codeMedium)
                            .foregroundStyle(EdithBrand.accentText)
                        Text(cmd)
                            .font(EdithTokens.Typography.codeMedium)
                            .foregroundStyle(EdithBrand.ink)
                            .lineLimit(4)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                    )
                    if let note = item.cleanedContextNote, !note.isEmpty {
                        Text(note)
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.muted)
                            .lineLimit(3)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                } else {
                    let cleaned = MarkdownFormatter.notificationBody(item.subtitle, options: [], maxChars: 240)
                    if !cleaned.isEmpty {
                        Text(cleaned)
                            .font(EdithTokens.Typography.body)
                            .foregroundStyle(EdithBrand.ink)
                            .lineSpacing(2.5)
                            .lineLimit(5)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    if item.isTerminalConfirmation, let note = item.cleanedContextNote, !note.isEmpty {
                        Text(note)
                            .font(EdithTokens.Typography.metadata)
                            .foregroundStyle(EdithBrand.muted)
                            .lineLimit(3)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                if !item.displayNativeOptions.isEmpty {
                    VStack(spacing: 6) {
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
                            .disabled(isPending)
                        }
                    }
                    .opacity(isPending ? 0.55 : 1)
                }
            } else {
                let cmd = (item.command ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !cmd.isEmpty {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text("$")
                            .font(EdithTokens.Typography.codeMedium)
                            .foregroundStyle(EdithBrand.accentText)
                        Text(cmd)
                            .font(EdithTokens.Typography.codeMedium)
                            .foregroundStyle(EdithBrand.ink)
                            .lineLimit(4)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                    )
                }
                let reasonText = MarkdownFormatter.notificationBody(item.cleanedContextNote ?? item.subtitle, maxChars: 140)
                if !reasonText.isEmpty && reasonText != cmd {
                    Text(reasonText)
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }

            if isPending {
                HStack(spacing: EdithTokens.Space.sm) {
                    EdithPixelLoader(variant: .dots, size: EdithTokens.Size.loader, label: "Sending decision", accessible: false)
                    Text("Sending decision…")
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)
                }
            } else if let inlineError {
                EdithNotice(tone: .danger, title: inlineError)
            }

            if item.isQuestion {
                EdithHairline()
                HStack(spacing: 6) {
                    if item.isTerminalConfirmation && item.hasInteractiveQuestionOptions {
                        Button {
                            hud.dismiss(alertKey: alertKey)
                            hud.onJump(item)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "arrow.up.right")
                                    .font(.system(size: 10, weight: .semibold))
                                Text(item.hostAppLabel.map { "Open \($0)" } ?? "Open agent")
                                    .lineLimit(1)
                            }
                        }
                        .buttonStyle(EdithQuietButtonStyle(size: .compact))
                        .disabled(isPending)
                    } else {
                        Button(item.hostAppLabel.map { "Open \($0)" } ?? "Open agent") {
                            hud.dismiss(alertKey: alertKey)
                            hud.onJump(item)
                        }
                        .buttonStyle(EdithPrimaryButtonStyle(size: .compact))
                        .fixedSize(horizontal: true, vertical: false)
                        .disabled(isPending)
                    }

                    if !item.isTerminalConfirmation {
                        Button(inputOpen ? "Hide" : "Reply…") {
                            hud.toggleInput(for: alertKey)
                        }
                        .buttonStyle(EdithSecondaryButtonStyle(size: .compact))
                        .fixedSize(horizontal: true, vertical: false)
                        .disabled(isPending)
                    }

                    Spacer(minLength: 4)

                    Button("Dismiss") {
                        hud.onDismiss(item)
                    }
                    .buttonStyle(EdithQuietButtonStyle(size: .compact))
                    .fixedSize(horizontal: true, vertical: false)
                    .disabled(isPending)
                }
            } else if !inputOpen || trimmedDraft.isEmpty {
                if let pair = binaryApprovalPair {
                    EdithHairline()
                    HStack(spacing: 6) {
                        Button {
                            hud.dismiss(alertKey: alertKey)
                            hud.onJump(item)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "arrow.up.right")
                                    .font(.system(size: 10, weight: .semibold))
                                Text(item.hostAppLabel ?? "Open")
                                    .lineLimit(1)
                            }
                        }
                        .buttonStyle(EdithQuietButtonStyle(size: .compact))
                        .disabled(isPending)

                        Button(inputOpen ? "Hide" : "Note") {
                            hud.toggleInput(for: alertKey)
                        }
                        .buttonStyle(EdithQuietButtonStyle(size: .compact, active: inputOpen))
                        .fixedSize(horizontal: true, vertical: false)
                        .disabled(isPending)

                        Spacer(minLength: 4)

                        Button(pair.deny.label) {
                            hud.selectNativeOption(for: item, option: pair.deny)
                        }
                        .buttonStyle(EdithDangerButtonStyle(size: .compact))
                        .fixedSize(horizontal: true, vertical: false)
                        .disabled(isPending)

                        Button(pair.approve.label) {
                            hud.selectNativeOption(for: item, option: pair.approve)
                        }
                        .buttonStyle(EdithPrimaryButtonStyle(size: .compact))
                        .fixedSize(horizontal: true, vertical: false)
                        .disabled(isPending)
                    }
                    .opacity(isPending ? 0.55 : 1)
                } else {
                    VStack(spacing: 8) {
                        VStack(spacing: 6) {
                            ForEach(Array(item.displayNativeOptions.prefix(6).enumerated()), id: \.element.id) { idx, opt in
                                NativeOptionRowButton(option: opt, index: idx) {
                                    hud.selectNativeOption(for: item, option: opt)
                                }
                                .disabled(isPending)
                            }
                        }
                        .opacity(isPending ? 0.55 : 1)

                        EdithHairline()

                        HStack(spacing: 6) {
                            Button {
                                hud.dismiss(alertKey: alertKey)
                                hud.onJump(item)
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "arrow.up.right")
                                        .font(.system(size: 10, weight: .semibold))
                                    Text(item.hostAppLabel.map { "Open \($0)" } ?? "Open agent")
                                        .lineLimit(1)
                                }
                            }
                            .buttonStyle(EdithQuietButtonStyle(size: .compact))
                            .disabled(isPending)

                            Spacer(minLength: 4)

                            Button(inputOpen ? "Hide note" : "Add note…") {
                                hud.toggleInput(for: alertKey)
                            }
                            .buttonStyle(EdithQuietButtonStyle(size: .compact, active: inputOpen))
                            .fixedSize(horizontal: true, vertical: false)
                            .disabled(isPending)
                        }
                    }
                }
            }

            if inputOpen {
                VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
                    TextField(
                        item.isQuestion ? "Reply to \(who)…" : "Optional steering note…",
                        text: Binding(
                            get: { hud.draftNotes[alertKey] ?? "" },
                            set: { hud.draftNotes[alertKey] = $0 }
                        )
                    )
                    .textFieldStyle(.plain)
                    .font(EdithTokens.Typography.body)
                    .foregroundStyle(EdithBrand.ink)
                    .focused($inputFocused)
                    .padding(.horizontal, EdithTokens.Space.sm)
                    .frame(minHeight: EdithTokens.Size.control)
                    .background(EdithBrand.field, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous)
                            .strokeBorder(EdithBrand.inputBorder.opacity(0.7), lineWidth: hairline)
                    )
                    .onSubmit {
                        // Return submits non-empty answer ONLY for questions; never decides permissions.
                        if item.isQuestion && !trimmedDraft.isEmpty {
                            hud.submitSteer(for: item, decision: "reply")
                        }
                    }

                    if item.isQuestion {
                        HStack {
                            Spacer()
                            Button("Send reply") {
                                hud.submitSteer(for: item, decision: "reply")
                            }
                            .buttonStyle(EdithPrimaryButtonStyle(size: .compact, isLoading: isPending, loadingVariant: .dots))
                            .disabled(trimmedDraft.isEmpty || isPending)
                        }
                    } else if !trimmedDraft.isEmpty {
                        HStack(spacing: EdithTokens.Space.sm) {
                            Spacer()
                            Button("Deny with note") {
                                hud.submitSteer(for: item, decision: "deny")
                            }
                            .buttonStyle(EdithDangerButtonStyle(size: .compact))
                            .disabled(isPending)

                            Button("Approve with note") {
                                hud.submitSteer(for: item, decision: "approve")
                            }
                            .buttonStyle(EdithPrimaryButtonStyle(size: .compact, isLoading: isPending, loadingVariant: .drive))
                            .disabled(isPending)
                        }
                    }
                }
                .onAppear {
                    inputFocused = true
                }
            }
        }
        .padding(14)
        .frame(width: EdithTokens.Size.hudCard)
        .background(HUDSurfaceBackdrop(cornerRadius: cardRadius, opacity: 0.92))
        .clipShape(RoundedRectangle(cornerRadius: cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: cardRadius, style: .continuous)
                .strokeBorder(EdithBrand.hairlineStrong.opacity(0.65), lineWidth: hairline)
        )
        .shadow(color: Color.black.opacity(0.14), radius: 18, x: 0, y: 8)
        .shadow(color: Color.black.opacity(0.06), radius: 4, x: 0, y: 2)
        .onHover { hovering in
            hud.setHovered(alertKey, hovered: hovering)
        }
        .onExitCommand {
            hud.handleEscape()
        }
    }
}

#if DEBUG
@MainActor
enum EdithSnapshotViews {
    static func pairing(
        hud: AlertHUDController,
        device: PendingRemoteDevice
    ) -> some View {
        PairingHUDCardView(
            hud: hud,
            permissions: hud.pendingPairPermissions,
            device: device
        )
        .padding(.top, 10)
        .padding(.horizontal, 24)
        .padding(.bottom, 28)
        .frame(width: EdithTokens.Size.hud, alignment: .trailing)
    }

    static func alerts(
        hud: AlertHUDController
    ) -> some View {
        AlertHUDStackView(hud: hud)
    }

    static func approval(
        hud: AlertHUDController,
        item: ApprovalEntry
    ) -> some View {
        AlertHUDCardView(hud: hud, item: item)
            .padding(.top, 10)
            .padding(.horizontal, 24)
            .padding(.bottom, 28)
            .frame(width: EdithTokens.Size.hud, alignment: .trailing)
    }

    static func popover(
        controller: DaemonController,
        presentation: MenuBarPopoverView.PresentationConfig = .init()
    ) -> some View {
        MenuBarPopoverView(controller: controller, presentation: presentation)
    }

    static func components() -> some View {
        EdithDesignSystemShowcase()
    }

    static func welcomeSignIn(
        controller: DaemonController,
        welcome: EdithWelcomeWindowController? = nil
    ) -> some View {
        let state = welcome ?? EdithWelcomeWindowController(initialStep: .signIn)
        return WelcomeSignInView(controller: controller, welcome: state)
            .frame(
                width: EdithWelcomeWindowController.defaultSize.width,
                height: EdithWelcomeWindowController.defaultSize.height
            )
            .background(EdithBrand.canvas)
    }

    static func welcomeSetup(
        controller: DaemonController,
        welcome: EdithWelcomeWindowController? = nil,
        phoneExpanded: Bool = true
    ) -> some View {
        let state = welcome ?? EdithWelcomeWindowController(initialStep: .setup)
        return WelcomeSetupView(controller: controller, welcome: state, initialPhoneExpanded: phoneExpanded)
            .frame(
                width: EdithWelcomeWindowController.defaultSize.width,
                height: EdithWelcomeWindowController.defaultSize.height
            )
            .background(EdithBrand.canvas)
    }
}
#endif

struct PairingQRCodeView: View {
    let payload: String
    var size: CGFloat = 120
    @Environment(\.displayScale) private var scale
    private static let context = CIContext()

    private var image: NSImage? {
        guard !payload.isEmpty else { return nil }
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(payload.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        guard let cgImage = Self.context.createCGImage(scaled, from: scaled.extent) else { return nil }
        return NSImage(cgImage: cgImage, size: NSSize(width: scaled.extent.width, height: scaled.extent.height))
    }

    var body: some View {
        let hairline = 1 / max(1, scale)
        Group {
            if let image {
                Image(nsImage: image)
                    .interpolation(.none)
                    .resizable()
                    .scaledToFit()
                    .frame(width: size, height: size)
                    .padding(size < 80 ? 5 : EdithTokens.Space.sm)
                    .background(Color.white)
                    .overlay(
                        RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous)
                            .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous))
                    .accessibilityLabel("Pairing QR code")
            } else {
                Text("QR unavailable. Enter the code.")
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                    .multilineTextAlignment(.center)
                    .padding(EdithTokens.Space.md)
                    .frame(width: size + 16, height: size + 16)
                    .background(EdithBrand.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous)
                            .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: EdithTokens.Radius.control, style: .continuous))
            }
        }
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
                    .accessibilityValue(
                        pendingCount > 0
                            ? "\(pendingCount) \(pendingCount == 1 ? "request needs" : "requests need") attention"
                            : ""
                    )
                if pendingCount > 0 {
                    Text("\(pendingCount)")
                }
            }
        }
        .menuBarExtraStyle(.window)
    }
}
