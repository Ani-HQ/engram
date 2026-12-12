import AppKit
import Foundation
import SwiftUI

struct DaemonStatus: Decodable {
    let ok: Bool
    let version: String
    let pid: Int
    let backend: String
    let cloudConfigured: Bool
    let host: String?
    let cacheEntries: Int
    let walPending: Int
    let walFailed: Int
}

struct ToolEntry: Identifiable, Equatable {
    let id: String
    let name: String
    let configPaths: [String]
    var connected: Bool
}

private enum Brand {
    static let canvas = Color(red: 0.067, green: 0.075, blue: 0.075)      // #111313
    static let surface = Color(red: 0.094, green: 0.106, blue: 0.102)     // #181B1A
    static let raised = Color(red: 0.082, green: 0.098, blue: 0.094)      // #151918
    static let ink = Color(red: 0.929, green: 0.929, blue: 0.929)         // #EDEDED
    static let muted = Color(red: 0.631, green: 0.667, blue: 0.651)       // #A1AAA6
    static let accent = Color(red: 0.467, green: 0.851, blue: 0.678)      // #77D9AD
    static let accentInk = Color(red: 0.063, green: 0.149, blue: 0.106)   // #10261B
    static let warning = Color(red: 0.929, green: 0.776, blue: 0.525)     // #EDC686
    static let hairline = Color(red: 0.165, green: 0.192, blue: 0.184)    // #2A312F
}

@MainActor
final class DaemonController: ObservableObject {
    @Published var status: DaemonStatus?
    @Published var lastMessage: String = "Checking local hub..."
    @Published var isBusy: Bool = false
    @Published var patchingToolId: String?
    @Published var tools: [ToolEntry] = []

    private var daemonProcess: Process?
    private var spawnedDaemon: Bool = false
    private var pollTimer: Timer?
    private let port: Int = 41937

    init() {
        scanTools()
        probeAndStartIfNeeded()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.refresh()
                self?.scanTools()
            }
        }
    }

    deinit {
        pollTimer?.invalidate()
        if spawnedDaemon, let proc = daemonProcess, proc.isRunning {
            proc.terminate()
        }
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

    func probeAndStartIfNeeded() {
        guard let url = URL(string: "http://127.0.0.1:\(port)/status") else { return }
        var req = URLRequest(url: url, timeoutInterval: 1.0)
        req.httpMethod = "GET"
        URLSession.shared.dataTask(with: req) { [weak self] data, _, _ in
            Task { @MainActor in
                guard let self else { return }
                if let data, let decoded = try? JSONDecoder().decode(DaemonStatus.self, from: data), decoded.ok {
                    self.status = decoded
                    self.lastMessage = decoded.cloudConfigured
                        ? "Connected to \(decoded.host ?? "Engram Cloud")"
                        : "Local hub ready"
                } else {
                    self.startDaemonIfNeeded()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
                        self.refresh()
                    }
                }
            }
        }.resume()
    }

    func startDaemonIfNeeded() {
        if let proc = daemonProcess, proc.isRunning { return }
        guard let bin = locateBinary("engramd") else {
            lastMessage = "engramd binary not found in app bundle or ~/.local/bin"
            return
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
            lastMessage = "Starting local hub..."
        } catch {
            lastMessage = "Could not start engramd: \(error.localizedDescription)"
        }
    }

    func refresh() {
        guard let url = URL(string: "http://127.0.0.1:\(port)/status") else { return }
        var req = URLRequest(url: url, timeoutInterval: 1.5)
        req.httpMethod = "GET"
        URLSession.shared.dataTask(with: req) { [weak self] data, _, error in
            Task { @MainActor in
                guard let self else { return }
                if let data, let decoded = try? JSONDecoder().decode(DaemonStatus.self, from: data) {
                    self.status = decoded
                    self.lastMessage = decoded.cloudConfigured
                        ? "Connected to \(decoded.host ?? "Engram Cloud")"
                        : "Local hub ready (sign in to sync)"
                } else if let error {
                    self.status = nil
                    self.lastMessage = "Hub offline: \(error.localizedDescription)"
                }
            }
        }.resume()
    }

    func syncNow() {
        guard let url = URL(string: "http://127.0.0.1:\(port)/sync") else { return }
        isBusy = true
        var req = URLRequest(url: url, timeoutInterval: 5.0)
        req.httpMethod = "POST"
        URLSession.shared.dataTask(with: req) { [weak self] _, _, _ in
            Task { @MainActor in
                self?.isBusy = false
                self?.lastMessage = "Queue synced"
                self?.refresh()
            }
        }.resume()
    }

    func patchHarness(_ harness: String) {
        guard let bin = locateBinary("engramd") else {
            lastMessage = "engramd binary not found"
            return
        }
        patchingToolId = harness
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let proc = Process()
            proc.executableURL = bin
            proc.arguments = ["patch", "--harness", harness, "--url", "http://127.0.0.1:\(self?.port ?? 41937)/mcp", "--apply"]
            let pipe = Pipe()
            proc.standardOutput = pipe
            proc.standardError = pipe
            let ok: Bool
            do {
                try proc.run()
                proc.waitUntilExit()
                ok = proc.terminationStatus == 0
            } catch {
                ok = false
            }
            Task { @MainActor in
                self?.patchingToolId = nil
                self?.lastMessage = ok ? "Connected \(harness) to local hub" : "Could not connect \(harness)"
                self?.scanTools()
                self?.refresh()
            }
        }
    }

    func scanTools() {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let definitions: [(String, String, [String])] = [
            ("claude-code", "Claude Code", ["\(home)/.claude.json", "\(home)/.claude/settings.json"]),
            ("codex", "Codex", ["\(home)/.codex/config.toml"]),
            ("cursor", "Cursor", ["\(home)/.cursor/mcp.json"]),
            ("claude-desktop", "Claude Desktop", ["\(home)/Library/Application Support/Claude/claude_desktop_config.json"]),
            ("vscode", "VS Code", ["\(home)/Library/Application Support/Code/User/mcp.json"]),
            ("windsurf", "Windsurf", ["\(home)/.codeium/windsurf/mcp_config.json"]),
        ]
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let scanned = definitions.map { id, name, paths in
                let isWired = paths.contains { path in
                    guard let content = try? String(contentsOfFile: path, encoding: .utf8) else { return false }
                    return content.localizedCaseInsensitiveContains("engram")
                }
                return ToolEntry(id: id, name: name, configPaths: paths, connected: isWired)
            }
            Task { @MainActor in
                if self?.tools != scanned {
                    self?.tools = scanned
                }
            }
        }
    }

    func consoleURL(hash: String? = nil) -> URL? {
        let rawHost = (status?.host?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? status!.host!.trimmingCharacters(in: .whitespacesAndNewlines)
            : "https://engram.ani.computer"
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

    func shutdownForQuit() {
        pollTimer?.invalidate()
        if spawnedDaemon, let proc = daemonProcess, proc.isRunning {
            proc.terminate()
        }
        NSApplication.shared.terminate(nil)
    }
}

struct MenuBarPopoverView: View {
    @ObservedObject var controller: DaemonController

    private var statusColor: Color {
        guard let st = controller.status, st.ok else { return Brand.warning }
        return st.walFailed > 0 ? Brand.warning : Brand.accent
    }

    private var statusLabel: String {
        guard let st = controller.status, st.ok else { return "Offline" }
        return st.walFailed > 0 ? "Sync warning" : "Online"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            headerSection
            statsSection
            quickJumpSection
            localAgentsSection
            footerSection
        }
        .padding(14)
        .frame(width: 320)
        .background(Brand.canvas)
        .foregroundStyle(Brand.ink)
        .preferredColorScheme(.dark)
    }

    private var headerSection: some View {
        HStack(spacing: 10) {
            ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Brand.accent.opacity(0.14))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(Brand.accent.opacity(0.32), lineWidth: 1)
                    )
                Image(systemName: "waveform.path.ecg")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Brand.accent)
            }
            .frame(width: 32, height: 32)

            VStack(alignment: .leading, spacing: 2) {
                Text("Engram")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Brand.ink)
                Text(controller.lastMessage)
                    .font(.system(size: 11))
                    .foregroundStyle(Brand.muted)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            Spacer()

            HStack(spacing: 5) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 6, height: 6)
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

    private var statsSection: some View {
        HStack(spacing: 8) {
            if let st = controller.status {
                StatChip(label: "Cache", value: "\(st.cacheEntries)")
                StatChip(label: "Queue", value: "\(st.walPending)")
                StatChip(label: "Auth", value: st.backend == "macos-keychain" ? "Keychain" : st.backend)
            } else {
                Button {
                    controller.probeAndStartIfNeeded()
                } label: {
                    Label("Start Local Hub", systemImage: "play.fill")
                        .font(.system(size: 11, weight: .medium))
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(Brand.accent)
                .foregroundStyle(Brand.accentInk)
            }

            if controller.status != nil {
                Button {
                    controller.syncNow()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.triangle.2.circlepath")
                        Text(controller.isBusy ? "Syncing" : "Sync")
                    }
                    .font(.system(size: 11, weight: .medium))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(Brand.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .strokeBorder(Brand.hairline, lineWidth: 1)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(controller.isBusy)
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

    private var localAgentsSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("LOCAL AGENTS")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Brand.muted)
                Spacer()
                Text("\(controller.tools.filter(\.connected).count)/\(controller.tools.count) connected")
                    .font(.system(size: 10))
                    .foregroundStyle(Brand.muted)
            }

            VStack(spacing: 0) {
                ForEach(Array(controller.tools.enumerated()), id: \.element.id) { index, tool in
                    if index > 0 {
                        Divider().background(Brand.hairline)
                    }
                    HStack(spacing: 8) {
                        Image(systemName: tool.connected ? "checkmark.circle.fill" : "circle")
                            .font(.system(size: 12))
                            .foregroundStyle(tool.connected ? Brand.accent : Brand.muted.opacity(0.6))
                        Text(tool.name)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(Brand.ink)
                        Spacer()
                        if controller.patchingToolId == tool.id {
                            ProgressView()
                                .controlSize(.small)
                        } else if tool.connected {
                            Text("Connected")
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(Brand.accent)
                        } else {
                            Button("Connect") {
                                controller.patchHarness(tool.id)
                            }
                            .buttonStyle(.plain)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(Brand.ink)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(Brand.raised)
                            .overlay(
                                RoundedRectangle(cornerRadius: 5, style: .continuous)
                                    .strokeBorder(Brand.hairline, lineWidth: 1)
                            )
                            .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                            .disabled(controller.patchingToolId != nil)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                }
            }
            .background(Brand.surface)
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(Brand.hairline, lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
    }

    private var footerSection: some View {
        HStack(spacing: 8) {
            Button {
                controller.openConsole()
            } label: {
                Text("Open Engram Console")
                    .font(.system(size: 12, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 7)
                    .background(Brand.accent)
                    .foregroundStyle(Brand.accentInk)
                    .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .buttonStyle(.plain)

            Button {
                controller.shutdownForQuit()
            } label: {
                Image(systemName: "power")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(Brand.muted)
                    .frame(width: 30, height: 30)
                    .background(Brand.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(Brand.hairline, lineWidth: 1)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .buttonStyle(.plain)
            .help("Quit Engram Menu Bar")
        }
    }
}

private struct StatChip: View {
    let label: String
    let value: String

    var body: some View {
        HStack(spacing: 4) {
            Text(label)
                .foregroundStyle(Brand.muted)
            Text(value)
                .fontWeight(.semibold)
                .foregroundStyle(Brand.ink)
        }
        .font(.system(size: 11))
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity)
        .background(Brand.surface)
        .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .strokeBorder(Brand.hairline, lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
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
            .padding(.vertical, 8)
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

@main
struct EngramMenuBarApp: App {
    @StateObject private var controller = DaemonController()

    var body: some Scene {
        MenuBarExtra {
            MenuBarPopoverView(controller: controller)
        } label: {
            Label("Engram", systemImage: controller.status?.ok == true ? "waveform.path.ecg" : "waveform.path.ecg.rectangle")
        }
        .menuBarExtraStyle(.window)
    }
}
