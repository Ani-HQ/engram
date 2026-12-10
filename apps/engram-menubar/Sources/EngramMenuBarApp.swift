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

@MainActor
final class DaemonController: ObservableObject {
    @Published var status: DaemonStatus?
    @Published var lastMessage: String = "Starting engramd..."
    @Published var isBusy: Bool = false

    private var daemonProcess: Process?
    private var pollTimer: Timer?
    private let port: Int = 41937

    init() {
        startDaemonIfNeeded()
        refresh()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.refresh()
            }
        }
    }

    deinit {
        pollTimer?.invalidate()
        if let proc = daemonProcess, proc.isRunning {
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
            lastMessage = "engramd running locally"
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
                    self.lastMessage = "Daemon unreachable: \(error.localizedDescription)"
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
                self?.lastMessage = "Sync requested"
                self?.refresh()
            }
        }.resume()
    }

    func patchHarness(_ harness: String) {
        guard let bin = locateBinary("engramd") else {
            lastMessage = "engramd binary not found"
            return
        }
        isBusy = true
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
                self?.isBusy = false
                self?.lastMessage = ok ? "Connected \(harness) to local hub" : "Could not patch \(harness)"
            }
        }
    }

    func openConsole() {
        let target = status?.host ?? "https://engram.ani.computer"
        if let url = URL(string: target) {
            NSWorkspace.shared.open(url)
        }
    }
}

@main
struct EngramMenuBarApp: App {
    @StateObject private var controller = DaemonController()

    var body: some Scene {
        MenuBarExtra("Engram", systemImage: controller.status?.ok == true ? "waveform.path.ecg" : "waveform.path.ecg.rectangle") {
            VStack(alignment: .leading, spacing: 6) {
                Text("Engram Local Hub")
                    .font(.headline)
                Text(controller.lastMessage)
                    .font(.caption)
                    .foregroundStyle(.secondary)

                if let st = controller.status {
                    Divider()
                    Text("Keychain: \(st.backend)")
                        .font(.caption)
                    Text("Hot cache: \(st.cacheEntries) entries · Offline queue: \(st.walPending) pending")
                        .font(.caption)
                }

                Divider()
                Menu("Connect Local Tool") {
                    ForEach(["claude-code", "claude-desktop", "codex", "cursor", "vscode", "windsurf"], id: \.self) { harness in
                        Button("Connect \(harness)") {
                            controller.patchHarness(harness)
                        }
                        .disabled(controller.isBusy)
                    }
                }

                Button("Sync Offline Queue Now") {
                    controller.syncNow()
                }
                .disabled(controller.isBusy || controller.status == nil)

                Button("Open Engram Console") {
                    controller.openConsole()
                }

                Button("Refresh Status") {
                    controller.refresh()
                }

                Divider()
                Button("Quit Engram") {
                    NSApplication.shared.terminate(nil)
                }
                .keyboardShortcut("q")
            }
            .padding(8)
        }
    }
}
