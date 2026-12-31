import SwiftUI
import XCTest
@testable import EngramMenuBar

@MainActor
struct EdithSnapshotFixture {
    let name: String
    let size: CGSize
    let makeView: () -> AnyView
}

@MainActor
enum EdithSnapshotFixtures {
    static func isolatedController() -> DaemonController {
        DaemonController(remoteAdmin: { _, _, _, _ in
            XCTFail("Snapshot attempted a daemon request")
        })
    }

    static func isolatedHUD() -> AlertHUDController {
        AlertHUDController(
            pendingPairPermissions: PendingPairPermissions(),
            onApprove: { _, _ in },
            onDeny: { _, _ in },
            onSelectOption: { _, _ in },
            onReply: { _, _ in },
            onJump: { _ in },
            onDismiss: { _ in },
            onConfirmPair: { _ in },
            onCancelPair: {}
        )
    }

    private static func decode<T: Decodable>(_ type: T.Type, _ json: String) -> T {
        do {
            return try JSONDecoder().decode(T.self, from: Data(json.utf8))
        } catch {
            fatalError("Fixture JSON decode failed for \(T.self): \(error)")
        }
    }

    static func populatedOverview() -> AdminOverview {
        let fixedMs = Int64(EdithSnapshotRenderer.fixedNow.timeIntervalSince1970 * 1000)
        let recentMs = fixedMs - 90_000
        let staleMs = fixedMs - 20 * 60 * 1000
        let json = """
        {
          "ok": true,
          "daemon": {
            "version": "fixture-1.0",
            "pid": 42,
            "backend": "fixture",
            "cloudConfigured": true,
            "companionLinked": true,
            "host": "https://engram.ani.computer",
            "cacheEntries": 48,
            "walPending": 0,
            "walFailed": 2,
            "catalogVersion": 1
          },
          "workspace": {
            "id": 7,
            "name": "Example workspace",
            "role": "owner"
          },
          "cloudSyncing": false,
          "localAgents": [
            {
              "harness": "claude-code",
              "label": "Claude Code",
              "category": "cli",
              "iconSymbol": "terminal",
              "installed": true,
              "connected": true,
              "connectionMode": "hub",
              "configPath": "~/.claude.json",
              "connectionId": "conn_claude",
              "tokenName": "claude-mac",
              "accessMode": "read_write",
              "spheres": ["work", "projects"],
              "canManageScope": true,
              "launchMode": "terminal_cli",
              "promptAutoInjected": true
            },
            {
              "harness": "codex",
              "label": "Codex",
              "category": "cli",
              "iconSymbol": "terminal",
              "installed": true,
              "connected": false,
              "connectionMode": "none",
              "configPath": "~/.codex/config.toml",
              "accessMode": "read_write",
              "spheres": ["all"],
              "canManageScope": true,
              "launchMode": "terminal_cli",
              "promptAutoInjected": true
            },
            {
              "harness": "cursor",
              "label": "Cursor",
              "category": "ide",
              "iconSymbol": "curlybraces",
              "installed": false,
              "connected": false,
              "connectionMode": "none",
              "configPath": "~/.cursor/mcp.json",
              "accessMode": "read",
              "spheres": ["work"],
              "canManageScope": true,
              "launchMode": "ide_workspace",
              "promptAutoInjected": false
            }
          ],
          "cloudConnections": [
            {
              "id": "cloud_chatgpt",
              "kind": "oauth",
              "name": "chatgpt",
              "displayName": "ChatGPT",
              "harness": "chatgpt",
              "accessMode": "read",
              "spheres": ["work"]
            },
            {
              "id": "cloud_claude",
              "kind": "token",
              "name": "claude-web",
              "displayName": "Claude Web",
              "harness": "claude",
              "accessMode": "read_write",
              "spheres": ["work", "projects"]
            }
          ],
          "spheres": [
            { "slug": "work", "label": "Work" },
            { "slug": "projects", "label": "Projects" },
            { "slug": "personal", "label": "Personal" }
          ],
          "approvals": [
            {
              "kind": "permission",
              "id": "ear_perm_1",
              "localId": "perm_1",
              "title": "Run shell command",
              "subtitle": "Run database migration check against staging snapshot.",
              "harness": "claude-code",
              "agentLabel": "Claude Code",
              "project": "example-app",
              "branch": "feat/ui-polish",
              "tool": "Bash",
              "command": "cargo test --package engramd -- --nocapture",
              "recentTools": ["Read", "Edit", "Grep"],
              "reason": "Verify daemon admin endpoints after layout polish.",
              "terminal": { "hostAppName": "Ghostty" },
              "createdAt": "2026-12-18T04:58:00Z",
              "nativeOptions": [
                { "id": "approve_once", "label": "Allow once", "description": "This command", "decision": "approve", "tone": "primary", "interactive": true },
                { "id": "deny", "label": "Deny", "description": "Keep command blocked", "decision": "deny", "tone": "danger", "interactive": true }
              ]
            },
            {
              "kind": "question",
              "id": "ear_q_1",
              "localId": "q_1",
              "title": "Choose snapshot output target",
              "subtitle": "Should the visual check export **2x PNGs** for *both* palettes or only `Light`?",
              "harness": "codex",
              "agentLabel": "Codex",
              "project": "example-app",
              "branch": "main",
              "recentTools": ["Read", "Bash"],
              "options": ["Both Light and Dark", "Light only"],
              "terminal": { "hostAppName": "Warp" },
              "createdAt": "2026-12-18T04:55:00Z"
            },
            {
              "kind": "review",
              "id": "rev_1",
              "title": "Prefer 12pt card radius across Mac popover and HUD",
              "subtitle": "Proposed memory note for design system consistency.",
              "harness": "claude-code",
              "agentLabel": "Claude Code",
              "project": "design/tokens",
              "createdAt": "2026-12-18T04:40:00Z"
            },
            {
              "kind": "quarantine",
              "id": "quar_1",
              "title": "Cross-compartment write blocked",
              "subtitle": "Attempted write to personal sphere while scoped to work.",
              "project": "personal/notes",
              "createdAt": "2026-12-18T04:30:00Z"
            }
          ],
          "activeTasks": [
            {
              "id": "task_1",
              "taskId": "tsk_101",
              "title": "Audit Mac menu bar popover spacing",
              "objective": "Verify 16pt margins, 12pt card insets and switch contrast.",
              "next": "Run ImageRenderer snapshots in Light and Dark.",
              "project": "example-app",
              "sphere": "work",
              "assignedTo": "Codex",
              "signals": [],
              "updatedAt": "2026-12-18T04:50:00Z",
              "suggestedCwd": "/Users/example/example-app",
              "activeAgent": "Claude Code"
            }
          ],
          "recentWorkspaces": [
            {
              "path": "/Users/example/example-app",
              "label": "example-app",
              "displayPath": "~/example-app",
              "repo": "example-app",
              "branch": "main"
            }
          ],
          "terminals": [
            { "id": "ghostty", "label": "Ghostty", "appPath": "/Applications/Ghostty.app" }
          ],
          "preferredTerminal": "auto",
          "autoCaptureCommits": true,
          "remoteApprovalsEnabled": true,
          "pairedRuntimesCount": 2,
          "activeSessions": [
            {
              "repoKey": "example-app",
              "cwd": "/Users/example/example-app",
              "runtime": "claude-code",
              "label": "Claude Code",
              "sessionId": "sess_1",
              "lastEvent": "PreToolUse",
              "lastSeenMs": \(recentMs),
              "recentTools": ["Edit", "Bash"],
              "terminal": { "hostAppName": "Ghostty" },
              "sessionState": "working",
              "subagentCount": 1
            },
            {
              "repoKey": "example-app",
              "cwd": "/Users/example/example-app",
              "runtime": "codex",
              "label": "Codex",
              "sessionId": "sess_2",
              "lastEvent": "Stop",
              "lastSeenMs": \(recentMs),
              "recentTools": ["Read"],
              "terminal": { "hostAppName": "Warp" },
              "sessionState": "waiting",
              "lastSummary": "Finished running snapshot assertions. Ready for visual review."
            },
            {
              "repoKey": "cloud::chatgpt",
              "cwd": "/cloud/remote",
              "runtime": "chatgpt",
              "label": "ChatGPT",
              "sessionId": "cloud_chatgpt",
              "lastEvent": "CloudMcpContact",
              "lastSeenMs": \(recentMs),
              "recentTools": ["MCP active"]
            },
            {
              "repoKey": "docs-site",
              "cwd": "/Users/example/docs-site",
              "runtime": "cursor",
              "label": "Cursor",
              "sessionId": "sess_4",
              "lastEvent": "Heartbeat",
              "lastSeenMs": \(staleMs),
              "recentTools": []
            }
          ],
          "pendingDrains": [
            {
              "id": "drain_1",
              "repoKey": "example-app",
              "cwd": "/Users/example/example-app",
              "sourceRuntime": "claude-code",
              "sourceLabel": "Claude Code",
              "targetHarness": "codex",
              "targetLabel": "Codex",
              "status": "waiting_for_checkpoint",
              "promptInjected": true,
              "remainingSecs": 18
            }
          ],
          "agentUsage": [
            {
              "harness": "codex",
              "label": "Codex",
              "quotaSupported": true,
              "source": "local_logs",
              "planType": "plus",
              "todayTokens": 148220,
              "windows": [
                {
                  "id": "five_hour",
                  "label": "5-hour window",
                  "usedPercent": 35.5,
                  "remainingPercent": 64.5,
                  "windowMinutes": 300,
                  "resetsAt": "2026-12-18T07:14:00Z",
                  "expired": false
                },
                {
                  "id": "weekly",
                  "label": "Weekly window",
                  "usedPercent": 96.0,
                  "remainingPercent": 4.0,
                  "windowMinutes": 10080,
                  "resetsAt": "2026-12-20T05:00:00Z",
                  "expired": false
                }
              ]
            },
            {
              "harness": "claude-code",
              "label": "Claude Code",
              "quotaSupported": false,
              "source": "local_logs",
              "todayTokens": 42100,
              "windows": []
            }
          ]
        }
        """
        return decode(AdminOverview.self, json)
    }

    static func populatedRemoteStatus() -> RemoteStatusResponse {
        decode(RemoteStatusResponse.self, """
        {
          "relayUrl": "wss://relay.example.test",
          "hasCredentials": true,
          "supportsDeviceCaps": true,
          "pendingDevice": {
            "id": "dev_pending",
            "label": "Example iPhone 16 Pro",
            "displayProfile": "RichMobile",
            "capsMask": 7
          },
          "devices": [
            {
              "id": "dev_phone",
              "label": "Studio iPhone",
              "connected": true,
              "hasRoute": true,
              "relayUrl": "wss://relay.example.test",
              "capsMask": 15,
              "caps": ["VIEW", "DECIDE", "STEER", "PTY_WRITE"],
              "displayProfile": "RichMobile",
              "capsRevision": 2,
              "capsSyncPending": false
            },
            {
              "id": "dev_browser",
              "label": "Safari Browser",
              "connected": false,
              "hasRoute": false,
              "relayUrl": "wss://relay.example.test",
              "capsMask": 7,
              "caps": ["VIEW", "DECIDE", "STEER"],
              "displayProfile": "RichMobile",
              "capsRevision": 1,
              "capsSyncPending": true
            }
          ],
          "wrap": {
            "ok": true,
            "dir": "~/.edith/bin",
            "agents": [
              { "id": "claude", "installed": true, "modified": false, "realBinary": true },
              { "id": "codex", "installed": true, "modified": false, "realBinary": true }
            ],
            "shellRc": true,
            "onPath": true
          }
        }
        """)
    }

    static func makePopulatedController(showRemotePairing: Bool = false) -> DaemonController {
        let controller = isolatedController()
        let overview = populatedOverview()
        controller.overview = overview
        controller.lastMessage = "Example workspace · Linked"
        controller.showRemotePairingCard = showRemotePairing
        if showRemotePairing {
            let remote = populatedRemoteStatus()
            controller.remoteStatus = remote
            controller.remoteWrapStatus = remote.wrap
            controller.remoteCapsStore.reconcilePolledDevices(remote.devices, pollStartedGeneration: 0)
            controller.pendingPairPermissions.syncPending(offerID: "offer_1", device: remote.pendingDevice)
            controller.pendingPairPermissions.supportsDeviceCaps = true
            controller.pendingPairPermissions.terminalKeyboard = true
            controller.pendingPairPermissions.startSessions = false
        }
        controller.ruleInput = "Never let Cursor read personal notes"
        controller.compiledRule = CompiledRulePreview(
            sourceNl: "Never let Cursor read personal notes",
            backTranslation: "Block Cursor from reading memories in the personal compartment.",
            ir: [:],
            toggles: [:]
        )
        return controller
    }

    static func makePairingHUD() -> (AlertHUDController, PendingRemoteDevice) {
        let hud = isolatedHUD()
        let device = PendingRemoteDevice(
            id: "dev_hud_pair",
            label: "Example iPhone 16 Pro",
            displayProfile: "RichMobile",
            capsMask: 7
        )
        hud.pendingPair = device
        hud.pendingPairPermissions.syncPending(offerID: "offer_hud", device: device)
        hud.pendingPairPermissions.supportsDeviceCaps = true
        hud.pendingPairPermissions.terminalKeyboard = true
        hud.pendingPairPermissions.startSessions = false
        return (hud, device)
    }

    static func makeWelcomeSignInController(pendingCode: String? = nil) -> DaemonController {
        let controller = isolatedController()
        let deviceAuthBlock: String
        if let code = pendingCode {
            deviceAuthBlock = """
            "deviceAuth": {
              "host": "https://engram.ani.computer",
              "userCode": "\(code)",
              "verificationUriComplete": "https://engram.ani.computer/device?code=\(code)",
              "connectAll": true,
              "status": "pending"
            },
            """
        } else {
            deviceAuthBlock = ""
        }
        let json = """
        {
          "ok": true,
          "daemon": {
            "version": "fixture-1.0",
            "pid": 42,
            "backend": "local",
            "cloudConfigured": false,
            "companionLinked": false,
            "host": "https://engram.ani.computer",
            "computerName": "Studio MacBook Pro",
            "cacheEntries": 0,
            "walPending": 0,
            "walFailed": 0,
            "catalogVersion": 1
          },
          \(deviceAuthBlock)
          "localAgents": [
            {
              "harness": "claude-desktop",
              "label": "Claude",
              "category": "desktop_chat",
              "group": "personal",
              "iconSymbol": "sparkles",
              "installed": true,
              "connected": false,
              "connectionMode": "none",
              "configPath": "~/Library/Application Support/Claude/claude_desktop_config.json"
            },
            {
              "harness": "claude-code",
              "label": "Claude Code",
              "category": "cli",
              "group": "coding",
              "iconSymbol": "terminal",
              "installed": true,
              "connected": false,
              "connectionMode": "none",
              "configPath": "~/.claude.json"
            }
          ]
        }
        """
        controller.overview = decode(AdminOverview.self, json)
        controller.lastMessage = pendingCode == nil ? "Sign in to sync your workspace" : "Waiting for browser approval."
        return controller
    }

    static func makeWelcomeSetupController() -> DaemonController {
        let controller = isolatedController()
        let json = """
        {
          "ok": true,
          "daemon": {
            "version": "fixture-1.0",
            "pid": 42,
            "backend": "cloud",
            "cloudConfigured": true,
            "companionLinked": true,
            "host": "https://engram.ani.computer",
            "computerName": "Studio MacBook Pro",
            "cacheEntries": 12,
            "walPending": 0,
            "walFailed": 0,
            "catalogVersion": 1
          },
          "workspace": {
            "id": 7,
            "name": "Example workspace",
            "role": "owner"
          },
          "localAgents": [
            {
              "harness": "claude-desktop",
              "label": "Claude",
              "category": "desktop_chat",
              "group": "personal",
              "iconSymbol": "sparkles",
              "installed": true,
              "connected": true,
              "connectionMode": "hub",
              "configPath": "~/Library/Application Support/Claude/claude_desktop_config.json"
            },
            {
              "harness": "chatgpt",
              "label": "ChatGPT",
              "category": "desktop_chat",
              "group": "personal",
              "iconSymbol": "sparkles",
              "installed": true,
              "connected": false,
              "connectionMode": "none",
              "configPath": "~/Library/Application Support/ChatGPT/config.json"
            },
            {
              "harness": "claude-code",
              "label": "Claude Code",
              "category": "cli",
              "group": "coding",
              "iconSymbol": "terminal",
              "installed": true,
              "connected": true,
              "connectionMode": "hub",
              "configPath": "~/.claude.json"
            },
            {
              "harness": "codex",
              "label": "Codex",
              "category": "cli",
              "group": "coding",
              "iconSymbol": "terminal",
              "installed": true,
              "connected": false,
              "connectionMode": "none",
              "configPath": "~/.codex/config.toml"
            },
            {
              "harness": "t3-code",
              "label": "T3 Code",
              "category": "ide",
              "group": "coding",
              "iconSymbol": "curlybraces",
              "installed": true,
              "connected": false,
              "connectionMode": "none",
              "configPath": "~/Library/Application Support/T3 Code/mcp.json"
            },
            {
              "harness": "cursor",
              "label": "Cursor",
              "category": "ide",
              "group": "coding",
              "iconSymbol": "curlybraces",
              "installed": false,
              "connected": false,
              "connectionMode": "none",
              "configPath": "~/.cursor/mcp.json"
            }
          ],
          "spheres": [
            { "slug": "work", "label": "Work" },
            { "slug": "personal", "label": "Personal" }
          ]
        }
        """
        controller.overview = decode(AdminOverview.self, json)
        controller.remoteStatus = decode(RemoteStatusResponse.self, """
        {
          "relayUrl": "wss://relay.example.test",
          "hasCredentials": true,
          "supportsDeviceCaps": true,
          "activeOffer": {
            "offerId": "offer_welcome",
            "pairingCode": "EDITH-4928-K7",
            "relayUrl": "wss://relay.example.test",
            "hostId": "mac_studio",
            "expiresAt": "2026-12-18T05:15:00Z"
          },
          "devices": []
        }
        """)
        return controller
    }

    static func makeAlertHUD() -> AlertHUDController {
        let hud = isolatedHUD()
        let overview = populatedOverview()
        let remoteItems = overview.approvals.filter { $0.isRemoteControl }
        let extra = decode(ApprovalEntry.self, """
        {
          "kind": "permission",
          "id": "ear_perm_2",
          "localId": "perm_2",
          "title": "Install dependency",
          "subtitle": "Install package updates",
          "harness": "claude-code",
          "agentLabel": "Claude Code",
          "project": "example-app",
          "tool": "Bash",
          "command": "bun install",
          "createdAt": "2026-12-18T04:59:00Z"
        }
        """)
        hud.items = remoteItems + [extra]
        return hud
    }

    static func core() -> [EdithSnapshotFixture] {
        [
            EdithSnapshotFixture(
                name: "popover",
                size: CGSize(width: 392, height: 636),
                makeView: {
                    let controller = makePopulatedController(showRemotePairing: false)
                    return AnyView(EdithSnapshotViews.popover(controller: controller))
                }
            ),
            EdithSnapshotFixture(
                name: "popover-full",
                size: CGSize(width: 392, height: 3920),
                makeView: {
                    let controller = makePopulatedController(showRemotePairing: true)
                    let config = MenuBarPopoverView.PresentationConfig(
                        expandedId: "cloud:cloud_chatgpt",
                        showOtherTools: true,
                        showMemoryReview: true,
                        showAllAgentUsage: true,
                        showAllLocalAgents: true,
                        unscrolled: true
                    )
                    return AnyView(EdithSnapshotViews.popover(controller: controller, presentation: config))
                }
            ),
            EdithSnapshotFixture(
                name: "pairing-hud",
                size: CGSize(width: 432, height: 300),
                makeView: {
                    let (hud, device) = makePairingHUD()
                    return AnyView(EdithSnapshotViews.pairing(hud: hud, device: device))
                }
            ),
            EdithSnapshotFixture(
                name: "alert-hud",
                size: CGSize(width: 432, height: 540),
                makeView: {
                    let hud = makeAlertHUD()
                    return AnyView(EdithSnapshotViews.alerts(hud: hud))
                }
            ),
            EdithSnapshotFixture(
                name: "alert-hud-multi-option",
                size: CGSize(width: 432, height: 340),
                makeView: {
                    let hud = isolatedHUD()
                    let multi = decode(ApprovalEntry.self, """
                    {
                      "kind": "permission",
                      "id": "ear_perm_multi",
                      "localId": "perm_multi",
                      "title": "Approve Bash",
                      "subtitle": "Run workspace unit tests",
                      "harness": "claude-code",
                      "agentLabel": "Claude Code",
                      "project": "engram",
                      "tool": "Bash",
                      "command": "cargo test -p engramd -- --test-threads=1",
                      "terminal": { "hostAppName": "Warp" },
                      "nativeOptions": [
                        { "id": "approve", "label": "Allow once", "description": "This command", "decision": "approve", "tone": "primary", "interactive": true },
                        { "id": "suggestion:0", "label": "Always allow cargo test", "description": "In this project", "decision": "approve", "tone": "secondary", "interactive": true },
                        { "id": "deny", "label": "Deny", "description": null, "decision": "deny", "tone": "danger", "interactive": true }
                      ],
                      "createdAt": "2026-12-18T04:59:00Z"
                    }
                    """)
                    hud.items = [multi]
                    return AnyView(EdithSnapshotViews.approval(hud: hud, item: multi))
                }
            ),
            EdithSnapshotFixture(
                name: "alert-hud-agy-unwrapped",
                size: CGSize(width: 432, height: 280),
                makeView: {
                    let hud = isolatedHUD()
                    let unwrapped = decode(ApprovalEntry.self, """
                    {
                      "kind": "question",
                      "id": "lqn_agy_unwrapped",
                      "localId": "lqn_agy_unwrapped",
                      "title": "Antigravity · Antigravity wants to run a command",
                      "subtitle": "Bash · cd /repos/inference && claude -p --model opus --restricted",
                      "harness": "antigravity",
                      "agentLabel": "Antigravity",
                      "project": "inference",
                      "tool": "agy_cli_confirm",
                      "command": "cd /Users/ani/repos/inference && claude -p --model opus --tools \\"Read,Grep,Glob\\" < /tmp/prompt.txt",
                      "reason": "Approve in Warp — restart agy in a new tab to approve directly from Edith.",
                      "terminal": { "hostAppName": "Warp" },
                      "nativeOptions": [],
                      "createdAt": "2026-12-18T04:59:00Z"
                    }
                    """)
                    hud.items = [unwrapped]
                    return AnyView(EdithSnapshotViews.approval(hud: hud, item: unwrapped))
                }
            ),
            EdithSnapshotFixture(
                name: "alert-hud-agy-pty-interactive",
                size: CGSize(width: 432, height: 340),
                makeView: {
                    let hud = isolatedHUD()
                    let wrapped = decode(ApprovalEntry.self, """
                    {
                      "kind": "question",
                      "id": "lqn_agy_pty",
                      "localId": "lqn_agy_pty",
                      "title": "Antigravity · Antigravity wants to run a command",
                      "subtitle": "Bash · cd /repos/inference && claude -p --model opus --restricted",
                      "harness": "antigravity",
                      "agentLabel": "Antigravity",
                      "project": "inference",
                      "tool": "agy_cli_confirm",
                      "command": "cd /Users/ani/repos/inference && claude -p --model opus --tools \\"Read,Grep,Glob\\" < /tmp/prompt.txt",
                      "terminal": { "hostAppName": "Warp" },
                      "nativeOptions": [
                        { "id": "pty:approve", "label": "Yes, run command", "description": "Runs in terminal", "decision": "approve", "tone": "primary", "interactive": true },
                        { "id": "pty:deny", "label": "No, cancel", "description": "Presses Esc", "decision": "deny", "tone": "danger", "interactive": true }
                      ],
                      "createdAt": "2026-12-18T04:59:00Z"
                    }
                    """)
                    hud.items = [wrapped]
                    return AnyView(EdithSnapshotViews.approval(hud: hud, item: wrapped))
                }
            ),
            EdithSnapshotFixture(
                name: "edith-components",
                size: CGSize(width: 392, height: 1180),
                makeView: {
                    AnyView(EdithSnapshotViews.components())
                }
            ),
            EdithSnapshotFixture(
                name: "welcome-signin",
                size: EdithWelcomeWindowController.defaultSize,
                makeView: {
                    let controller = makeWelcomeSignInController()
                    return AnyView(EdithSnapshotViews.welcomeSignIn(controller: controller))
                }
            ),
            EdithSnapshotFixture(
                name: "welcome-setup",
                size: EdithWelcomeWindowController.defaultSize,
                makeView: {
                    let controller = makeWelcomeSetupController()
                    return AnyView(EdithSnapshotViews.welcomeSetup(controller: controller, phoneExpanded: true))
                }
            ),
        ]
    }

    static func remoteConnectedOnlyStatus() -> RemoteStatusResponse {
        decode(RemoteStatusResponse.self, """
        {
          "relayUrl": "wss://relay.example.test",
          "hasCredentials": true,
          "supportsDeviceCaps": true,
          "devices": [
            {
              "id": "dev_phone",
              "label": "iPhone",
              "connected": true,
              "hasRoute": true,
              "relayUrl": "wss://relay.example.test",
              "capsMask": 31,
              "caps": ["VIEW", "DECIDE", "STEER", "PTY_WRITE", "SPAWN"],
              "displayProfile": "RichMobile",
              "capsRevision": 2,
              "capsSyncPending": false
            }
          ],
          "wrap": {
            "ok": true,
            "dir": "~/.edith/bin",
            "agents": [
              { "id": "claude", "installed": true, "modified": false, "realBinary": true },
              { "id": "codex", "installed": true, "modified": false, "realBinary": true },
              { "id": "gemini", "installed": true, "modified": false, "realBinary": true },
              { "id": "antigravity", "installed": true, "modified": false, "realBinary": true }
            ],
            "shellRc": true,
            "onPath": true
          }
        }
        """)
    }

    static func extraStates() -> [EdithSnapshotFixture] {
        [
            EdithSnapshotFixture(
                name: "popover-remote-open",
                size: CGSize(width: 392, height: 636),
                makeView: {
                    let controller = makePopulatedController(showRemotePairing: false)
                    controller.showRemotePairingCard = true
                    let remote = remoteConnectedOnlyStatus()
                    controller.remoteStatus = remote
                    controller.remoteWrapStatus = remote.wrap
                    controller.remoteCapsStore.reconcilePolledDevices(remote.devices, pollStartedGeneration: 0)
                    return AnyView(EdithSnapshotViews.popover(controller: controller))
                }
            ),
            EdithSnapshotFixture(
                name: "popover-starting",
                size: CGSize(width: 392, height: 636),
                makeView: {
                    let controller = isolatedController()
                    controller.overview = nil
                    controller.hubBootPhase = .loadingWorkspace
                    controller.lastMessage = "Loading your AI apps and workspace…"
                    return AnyView(EdithSnapshotViews.popover(controller: controller))
                }
            ),
            EdithSnapshotFixture(
                name: "popover-failed",
                size: CGSize(width: 392, height: 636),
                makeView: {
                    let controller = isolatedController()
                    controller.overview = nil
                    controller.hubBootPhase = .failed("Edith on this Mac took too long to start.")
                    controller.lastMessage = "Startup timed out"
                    return AnyView(EdithSnapshotViews.popover(controller: controller))
                }
            ),
            EdithSnapshotFixture(
                name: "welcome-signin-pending",
                size: EdithWelcomeWindowController.defaultSize,
                makeView: {
                    let controller = makeWelcomeSignInController(pendingCode: "K7M4-92QX")
                    return AnyView(EdithSnapshotViews.welcomeSignIn(controller: controller))
                }
            ),
            EdithSnapshotFixture(
                name: "popover-signed-out",
                size: CGSize(width: 392, height: 636),
                makeView: {
                    let controller = makeWelcomeSignInController()
                    return AnyView(EdithSnapshotViews.popover(controller: controller))
                }
            ),
        ]
    }
}
