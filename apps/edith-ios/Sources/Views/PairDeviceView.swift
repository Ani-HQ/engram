import SwiftUI

struct PairDeviceView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var code = ""
    @State private var email = ""
    @State private var credential = ""
    @State private var sentLink = false
    @State private var busy: Step?
    @State private var problem: String?
    @State private var paired: HostBinding?
    @FocusState private var focused: Step?

    private enum Step { case email, signIn, pair }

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
                        signInSection
                    }
                    if let problem {
                        Notice(text: problem).listRowBackground(Theme.paper).listRowInsets(EdgeInsets())
                    }
                    GatewaySection()
                }
            }
            .disabled(busy != nil)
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
                        Button("Cancel") { dismiss() }.disabled(busy != nil)
                    }
                }
            }
        }
        .tint(Theme.accent)
        .interactiveDismissDisabled(busy != nil)
        .onChange(of: model.gatewayURL) { clearFields() }
        .onDisappear { clearFields() }
    }

    private var signInSection: some View {
        Section {
            Text("Sign in with the account you use in the Edith menu bar on your Mac.")
                .foregroundStyle(Theme.muted)
            TextField("Email address", text: $email)
                .textContentType(.emailAddress)
                .keyboardType(.emailAddress)
                .focused($focused, equals: .email)
                .onSubmit { submit(.email) }
            Button { submit(.email) } label: {
                if busy == .email { ProgressView("Sending…") }
                else { Text(sentLink ? "Send another link" : "Email a sign-in link") }
            }
            .disabled(blank(email))
            if sentLink {
                Label {
                    Text("Link sent. Copy the link from your email without opening it, then paste it below.")
                        .font(.callout)
                } icon: {
                    Glyph("check", size: 20).foregroundStyle(Theme.accent)
                }
            }
            SecureField("Sign-in link or session token", text: $credential)
                .textContentType(.oneTimeCode)
                .privacySensitive()
                .focused($focused, equals: .signIn)
                .onSubmit { submit(.signIn) }
            Button { submit(.signIn) } label: {
                if busy == .signIn { ProgressView("Signing in…") }
                else { Text("Sign in") }
            }
            .buttonStyle(PrimaryAction())
            .disabled(blank(credential))
        } header: {
            Text("Workspace account")
        } footer: {
            Text("After signing in, enter the one-time code from your Mac.")
        }
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .listRowBackground(Theme.surface)
    }

    private func codeSection(_ workspace: String) -> some View {
        Section {
            Text("Open Edith in the Mac menu bar and choose “Pair Phone”. Enter the code within five minutes.")
                .foregroundStyle(Theme.muted)
            SecureField("One-time code", text: $code)
                .font(.body.monospaced())
                .textContentType(.oneTimeCode)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .privacySensitive()
                .focused($focused, equals: .pair)
                .onSubmit { submit(.pair) }
            Button { submit(.pair) } label: {
                if busy == .pair { ProgressView("Pairing…") }
                else { Text("Pair Mac") }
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
        credential = ""
        email = ""
        sentLink = false
        problem = nil
    }

    private func submit(_ step: Step) {
        let input = step == .pair ? code : step == .email ? email : credential
        guard busy == nil, !blank(input) else { return }
        busy = step
        problem = nil
        focused = nil
        Task {
            defer { busy = nil }
            do {
                guard let gateway = model.gateway else {
                    problem = "Unlock your device and try opening the gateway again."
                    return
                }
                switch step {
                case .email:
                    try await gateway.requestSignInLink(email: input.trimmingCharacters(in: .whitespacesAndNewlines))
                    sentLink = true
                    focused = .signIn
                case .signIn:
                    try await model.signIn(input)
                    clearFields()
                    focused = .pair
                case .pair:
                    try await model.pair(input)
                    clearFields()
                    paired = model.activeHost
                }
            } catch GatewayError.status(401) where step == .signIn {
                problem = "This link or session has expired or was already used. Request a new link."
            } catch GatewayError.status(401) where step == .pair {
                try? model.signOut()
                clearFields()
                problem = "Your session expired. Sign in again to pair your Mac."
            } catch GatewayError.status(409) where step == .pair {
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
