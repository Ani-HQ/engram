import SwiftUI

struct PairDeviceView: View {
    var initialCode: String? = nil

    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var code = ""
    @State private var scanningQR = false
    @State private var didSubmitInitial = false
    @State private var busy = false
    @State private var problem: String?
    @State private var paired: HostBinding?
    @State private var pendingClaim: PendingPairingClaim?
    @FocusState private var codeFocused: Bool

    var body: some View {
        NavigationStack {
            Form {
                if let claim = pendingClaim {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                                .controlSize(.small)
                                .tint(Theme.accent)
                            Text("Confirm on your Mac").font(.headline)
                        }
                        Text("On \(claim.binding.hostID), open Edith in the menu bar and choose “Confirm & Connect”.")
                        Text("You’ll be signed in and connected automatically.")
                            .foregroundStyle(Theme.muted)
                    }
                    .listRowBackground(Theme.surface)
                } else if let paired {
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
                } else if initialCode != nil, problem == nil {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                                .controlSize(.small)
                                .tint(Theme.accent)
                            Text("Connecting to your Mac…")
                                .foregroundStyle(Theme.ink)
                        }
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 12)
                    }
                    .listRowBackground(Theme.surface)
                } else {
                    codeSection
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
            .navigationTitle(navigationTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if paired != nil {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                } else {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") {
                            pendingClaim = nil
                            dismiss()
                        }.disabled(busy)
                    }
                }
            }
            .sheet(isPresented: $scanningQR) {
                QRScannerSheet { scanned in
                    if let parsed = GatewayClient.parsePairingCode(scanned) {
                        code = parsed
                        submitPair(with: parsed)
                    } else {
                        problem = "That QR code isn’t an Edith pairing code."
                    }
                }
            }
            .task {
                guard let initialCode, !didSubmitInitial else { return }
                didSubmitInitial = true
                if let parsed = GatewayClient.parsePairingCode(initialCode) {
                    code = parsed
                    submitPair(with: parsed)
                } else {
                    problem = "That QR code isn’t an Edith pairing code."
                }
            }
            .task(id: pendingClaim?.offerId) {
                guard let claim = pendingClaim else { return }
                await pollClaim(claim)
            }
        }
        .tint(Theme.accent)
        .interactiveDismissDisabled(busy)
        .onChange(of: model.gatewayURL) { clearFields() }
        .onDisappear { clearFields() }
    }

    private var navigationTitle: String {
        if pendingClaim != nil || paired != nil { return "Code accepted" }
        if initialCode != nil, problem == nil { return "Connecting…" }
        return model.gateway?.workspaceName == nil ? "Pair from your Mac" : "Pair a Mac"
    }

    private var codeSection: some View {
        Section {
            Text("Open Edith in the Mac menu bar and choose “Pair Phone”, then scan the QR code or enter it below.")
                .foregroundStyle(Theme.muted)
            Button { scanningQR = true } label: {
                HStack(spacing: 10) {
                    Image(systemName: "qrcode.viewfinder")
                    Text("Scan QR code")
                }
            }
            .buttonStyle(PrimaryAction())
            SecureField("Or enter one-time code", text: $code)
                .font(.body.monospaced())
                .textContentType(.oneTimeCode)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .privacySensitive()
                .focused($codeFocused)
                .onSubmit { submitPair(with: code) }
            if !blank(code) || busy {
                Button { submitPair(with: code) } label: {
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
            }
        } header: {
            Text(model.gateway?.workspaceName ?? "Pair from your Mac").textCase(nil)
        } footer: {
            Text(model.gateway?.workspaceName == nil
                 ? "Confirming on your Mac signs this iPhone in and connects automatically."
                 : "You’ll confirm this device on your Mac before connecting.")
        }
        .listRowBackground(Theme.surface)
    }

    private func blank(_ value: String) -> Bool {
        value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func clearFields() {
        code = ""
        pendingClaim = nil
        problem = nil
    }

    private func submitPair(with rawCode: String) {
        guard !busy, !blank(rawCode) else { return }
        busy = true
        problem = nil
        codeFocused = false
        Task {
            defer { busy = false }
            do {
                if model.gateway?.workspaceName != nil {
                    try await model.pair(rawCode)
                    code = ""
                    paired = model.activeHost
                } else {
                    let claim = try await model.claimPairing(rawCode)
                    code = ""
                    pendingClaim = claim
                }
            } catch GatewayError.status(401) {
                try? model.signOut()
                clearFields()
                problem = "Your session expired. Scan a fresh QR code from your Mac or sign in with email."
            } catch GatewayError.status(409) {
                problem = "Use a fresh pairing QR code from your Mac."
            } catch {
                problem = gatewayProblem(error)
            }
        }
    }

    private func pollClaim(_ claim: PendingPairingClaim) async {
        while !Task.isCancelled, pendingClaim?.offerId == claim.offerId {
            do {
                let confirmed = try await model.completePairingExchange(claim)
                if confirmed {
                    pendingClaim = nil
                    dismiss()
                    return
                }
            } catch GatewayError.status(409), GatewayError.status(401) {
                if pendingClaim?.offerId == claim.offerId {
                    pendingClaim = nil
                    problem = "This pairing code expired. Open Pair Phone on your Mac and scan a fresh QR code."
                }
                return
            } catch {
                // Retry transient network errors while the pairing window stays open.
            }
            try? await Task.sleep(for: .milliseconds(1500))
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
