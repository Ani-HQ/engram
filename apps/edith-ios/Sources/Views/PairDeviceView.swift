import SwiftUI

struct PairDeviceView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var code = ""
    @State private var scanningQR = false
    @State private var busy = false
    @State private var problem: String?
    @State private var paired: HostBinding?
    @FocusState private var codeFocused: Bool

    var body: some View {
        NavigationStack {
            Form {
                if let paired {
                    Section {
                        Label {
                            Text("Confirm on your Mac").font(.headline)
                        } icon: {
                            Glyph("link", size: 20).foregroundStyle(Theme.accent)
                        }
                        Text("On \(paired.hostID), open Edith in the menu bar. Check that the request is for \(paired.label), then choose “Confirm & Connect”.")
                        if paired.relayURL == nil {
                            Text("This Mac didn’t provide a relay address. Check its relay settings.")
                                .foregroundStyle(Theme.muted)
                        }
                    }
                    .listRowBackground(Theme.surface)
                } else {
                    if let workspace = model.gateway?.workspaceName {
                        codeSection(workspace)
                    } else {
                        SignInSection(
                            problem: $problem,
                            footerText: "After signing in, scan the QR code or enter the one-time code from your Mac."
                        ) {
                            codeFocused = true
                        }
                    }
                    if let problem {
                        Notice(text: problem).listRowBackground(Theme.paper).listRowInsets(EdgeInsets())
                    }
                    GatewaySection()
                }
            }
            .disabled(busy)
            .scrollDismissesKeyboard(.interactively)
            .scrollContentBackground(.hidden)
            .background(Theme.paper)
            .navigationTitle(paired == nil ? "Pair a Mac" : "Code accepted")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if paired != nil {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                } else {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { dismiss() }.disabled(busy)
                    }
                }
            }
            .sheet(isPresented: $scanningQR) {
                QRScannerSheet { scanned in
                    if let parsed = GatewayClient.parsePairingCode(scanned) {
                        code = parsed
                        submitPair()
                    } else {
                        problem = "That QR code isn’t an Edith pairing code."
                    }
                }
            }
        }
        .tint(Theme.accent)
        .interactiveDismissDisabled(busy)
        .onChange(of: model.gatewayURL) { clearFields() }
        .onDisappear { clearFields() }
    }

    private func codeSection(_ workspace: String) -> some View {
        Section {
            Text("Open Edith in the Mac menu bar and choose “Pair Phone”, then scan the QR code or enter it below.")
                .foregroundStyle(Theme.muted)
            Button { scanningQR = true } label: {
                Label("Scan QR code", systemImage: "qrcode.viewfinder")
            }
            SecureField("One-time code", text: $code)
                .font(.body.monospaced())
                .textContentType(.oneTimeCode)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .privacySensitive()
                .focused($codeFocused)
                .onSubmit { submitPair() }
            Button { submitPair() } label: {
                HStack(spacing: 10) {
                    if busy {
                        ProgressView()
                            .controlSize(.small)
                            .tint(Theme.accentInk)
                        Text("Pairing…")
                    } else {
                        Text("Pair Mac")
                    }
                }
            }
            .buttonStyle(PrimaryAction())
            .disabled(blank(code))
        } header: {
            Text(workspace).textCase(nil)
        } footer: {
            Text("You’ll confirm this device on your Mac before connecting.")
        }
        .listRowBackground(Theme.surface)
    }

    private func blank(_ value: String) -> Bool {
        value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func clearFields() {
        code = ""
        problem = nil
    }

    private func submitPair() {
        guard !busy, !blank(code) else { return }
        busy = true
        problem = nil
        codeFocused = false
        Task {
            defer { busy = false }
            do {
                try await model.pair(code)
                clearFields()
                paired = model.activeHost
            } catch GatewayError.status(401) {
                try? model.signOut()
                clearFields()
                problem = "Your session expired. Sign in again to pair your Mac."
            } catch GatewayError.status(409) {
                problem = "Check the workspace and use a fresh pairing code from your Mac."
            } catch {
                problem = gatewayProblem(error)
            }
        }
    }
}

/// Keep drafts separate from the active origin. A credential must never be
/// submitted while an edited address is still waiting for confirmation.
struct GatewaySection: View {
    @EnvironmentObject private var model: AppModel
    @State private var draft = ""
    @State private var editing = false
    @State private var problem: String?

    var body: some View {
        Section("Gateway") {
            Button {
                draft = model.gatewayURL
                problem = nil
                editing = true
            } label: {
                HStack {
                    Text(model.gatewayURL).foregroundStyle(.primary).multilineTextAlignment(.leading)
                    Spacer()
                    Text("Edit")
                }
            }
        }
        .listRowBackground(Theme.surface)
        .sheet(isPresented: $editing) {
            NavigationStack {
                Form {
                    Section {
                        TextField("Host URL", text: $draft)
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .onSubmit(save)
                        Button("Use default gateway") { draft = GatewayClient.defaultBaseURL.absoluteString }
                    } footer: {
                        Text("Only use a gateway you trust. Each gateway has its own account and paired Macs.")
                    }
                    .listRowBackground(Theme.surface)
                    if let problem { Text(problem).listRowBackground(Theme.surface) }
                }
                .scrollContentBackground(.hidden)
                .background(Theme.paper)
                .navigationTitle("Gateway")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { editing = false } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save", action: save).disabled(draft == model.gatewayURL && model.gateway != nil)
                    }
                }
            }
            .tint(Theme.accent)
        }
    }

    private func save() {
        do {
            try model.configure(draft)
            editing = false
        } catch { problem = gatewayProblem(error) }
    }
}
