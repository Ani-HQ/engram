import SwiftUI

struct SignInSection: View {
    @EnvironmentObject private var model: AppModel
    @Binding var problem: String?
    var footerText = "After signing in, you can pair Macs and receive push alerts."
    var onSignedIn: () -> Void

    @State private var email = ""
    @State private var code = ""
    @State private var codeSent = false
    @State private var busy: Step?
    @State private var lastAutoSubmittedCode: String?
    @FocusState private var focused: Step?

    private enum Step { case email, code }

    var body: some View {
        Section {
            Text("Sign in with the account you use in the Edith menu bar on your Mac.")
                .foregroundStyle(Theme.muted)
            TextField("Email address", text: $email)
                .textContentType(.emailAddress)
                .keyboardType(.emailAddress)
                .focused($focused, equals: .email)
                .onSubmit { sendCode() }
            Button { sendCode() } label: {
                if busy == .email { ProgressView("Sending…") }
                else { Text(codeSent ? "Code sent — Resend" : "Send sign-in code") }
            }
            .disabled(blank(email) || busy != nil)
            TextField("6-digit code", text: $code)
                .font(.body.monospacedDigit())
                .keyboardType(.numberPad)
                .textContentType(.oneTimeCode)
                .focused($focused, equals: .code)
                .onSubmit { verifyCode() }
            Button { verifyCode() } label: {
                if busy == .code { ProgressView("Signing in…") }
                else { Text("Sign in") }
            }
            .buttonStyle(PrimaryAction())
            .disabled(blank(email) || GatewayClient.normalizeSignInCode(code) == nil || busy != nil)
        } header: {
            Text("Workspace account")
        } footer: {
            Text(footerText)
        }
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .listRowBackground(Theme.surface)
        .onChange(of: email) {
            codeSent = false
            lastAutoSubmittedCode = nil
        }
        .onChange(of: code) {
            let digits = String(code.filter { $0.isASCII && $0.isNumber }.prefix(6))
            if digits != code {
                code = digits
                return
            }
            if codeSent, digits.count == 6, busy == nil, problem == nil, lastAutoSubmittedCode != digits {
                lastAutoSubmittedCode = digits
                verifyCode()
            }
        }
        .onChange(of: model.gatewayURL) {
            clearFields()
        }
    }

    private func blank(_ value: String) -> Bool {
        value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func clearFields() {
        email = ""
        code = ""
        codeSent = false
        lastAutoSubmittedCode = nil
        problem = nil
    }

    private func sendCode() {
        let trimmedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard busy == nil, !trimmedEmail.isEmpty else { return }
        busy = .email
        problem = nil
        focused = nil
        Task {
            defer { busy = nil }
            do {
                guard let gateway = model.gateway else {
                    problem = "Unlock your device and try opening the gateway again."
                    return
                }
                try await gateway.requestSignInLink(email: trimmedEmail)
                codeSent = true
                lastAutoSubmittedCode = nil
                focused = .code
            } catch GatewayError.status(404) {
                problem = "No Edith account found for this email."
            } catch {
                problem = gatewayProblem(error)
            }
        }
    }

    private func verifyCode() {
        let trimmedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard busy == nil, !trimmedEmail.isEmpty,
              let cleanCode = GatewayClient.normalizeSignInCode(code) else { return }
        busy = .code
        problem = nil
        focused = nil
        Task {
            defer { busy = nil }
            do {
                try await model.signIn(email: trimmedEmail, code: cleanCode)
                clearFields()
                onSignedIn()
            } catch GatewayError.status(401) {
                problem = "That code is invalid or expired. Tap Resend for a new code."
            } catch {
                problem = gatewayProblem(error)
            }
        }
    }
}

struct SignInSheetView: View {
    @Environment(\.dismiss) private var dismiss
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            Form {
                SignInSection(problem: $problem) {
                    dismiss()
                }
                if let problem {
                    Notice(text: problem)
                        .listRowBackground(Theme.paper)
                        .listRowInsets(EdgeInsets())
                }
                GatewaySection()
            }
            .scrollDismissesKeyboard(.interactively)
            .scrollContentBackground(.hidden)
            .background(Theme.paper)
            .navigationTitle("Sign in")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
        .tint(Theme.accent)
    }
}
