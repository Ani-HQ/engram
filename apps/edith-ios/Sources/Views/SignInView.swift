import SwiftUI

struct FourDigitCodeField: View {
    @Binding var code: String
    @FocusState.Binding var isFocused: Bool

    var body: some View {
        ZStack {
            HStack(spacing: 12) {
                ForEach(0..<4, id: \.self) { index in
                    let digit = digitAt(index)
                    let isActive = isFocused && (index == code.count || (index == 3 && code.count == 4))
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(Theme.sunken)
                        .overlay {
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(isActive ? Theme.accent : Theme.line, lineWidth: isActive ? 1.5 : 1)
                        }
                        .overlay {
                            if let digit {
                                Text(digit)
                                    .font(.title2.weight(.semibold).monospacedDigit())
                                    .foregroundStyle(Theme.ink)
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .frame(height: 56)
                }
            }
            TextField("", text: $code)
                .keyboardType(.numberPad)
                .textContentType(.oneTimeCode)
                .focused($isFocused)
                .tint(.clear)
                .foregroundStyle(.clear)
                .accentColor(.clear)
                .frame(maxWidth: .infinity, minHeight: 56)
                .contentShape(Rectangle())
                .accessibilityLabel("4-digit verification code")
                .accessibilityValue(code.isEmpty ? "Empty" : code)
        }
        .contentShape(Rectangle())
        .onTapGesture {
            isFocused = true
        }
    }

    private func digitAt(_ index: Int) -> String? {
        guard index < code.count else { return nil }
        let charIndex = code.index(code.startIndex, offsetBy: index)
        return String(code[charIndex])
    }
}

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
    @FocusState private var emailFocused: Bool
    @FocusState private var codeFocused: Bool

    private enum Step { case email, code }

    private var buttonDisabled: Bool {
        busy != nil || blank(email) || (!code.isEmpty && code.count < 4)
    }

    var body: some View {
        Section {
            Text("Sign in with the account you use in the Edith menu bar on your Mac.")
                .foregroundStyle(Theme.muted)
            TextField("Email address", text: $email)
                .textContentType(.emailAddress)
                .keyboardType(.emailAddress)
                .focused($emailFocused)
                .onSubmit { handlePrimaryAction() }
            FourDigitCodeField(code: $code, isFocused: $codeFocused)
                .padding(.vertical, 6)
            Button { handlePrimaryAction() } label: {
                HStack(spacing: 10) {
                    if busy == .email {
                        ProgressView()
                            .controlSize(.small)
                            .tint(Theme.accentInk)
                        Text("Sending code…")
                    } else if busy == .code {
                        ProgressView()
                            .controlSize(.small)
                            .tint(Theme.accentInk)
                        Text("Signing in…")
                    } else if !code.isEmpty {
                        Text("Sign in")
                    } else if codeSent {
                        Text("Resend code")
                    } else {
                        Text("Send code")
                    }
                }
            }
            .buttonStyle(PrimaryAction())
            .disabled(buttonDisabled)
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
            let digits = String(code.filter { $0.isASCII && $0.isNumber }.prefix(4))
            if digits != code {
                code = digits
                return
            }
            if codeSent, digits.count == 4, busy == nil, problem == nil, lastAutoSubmittedCode != digits {
                lastAutoSubmittedCode = digits
                verifyCode()
            }
        }
        .onChange(of: model.gatewayURL) {
            clearFields()
        }
    }

    private func handlePrimaryAction() {
        if code.isEmpty {
            sendCode()
        } else {
            verifyCode()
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
        emailFocused = false
        codeFocused = false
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
                codeFocused = true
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
        emailFocused = false
        codeFocused = false
        Task {
            defer { busy = nil }
            do {
                try await model.signIn(email: trimmedEmail, code: cleanCode)
                clearFields()
                onSignedIn()
            } catch GatewayError.status(401) {
                problem = "That code is invalid or expired. Clear the code and tap Resend code for a new one."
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
