import SwiftUI

/// Pure presentation of the two-step email OTP sign-in form.
struct SignInForm: View {
    enum Step: Equatable {
        case email
        case code
    }

    enum BusyState: Equatable {
        case sendingCode
        case signingIn
    }

    let step: Step
    @Binding var email: String
    @Binding var code: String
    let busy: BusyState?
    let problem: String?
    var onSendCode: () -> Void = {}
    var onHaveCode: () -> Void = {}
    var onVerifyCode: () -> Void = {}
    var onChangeEmail: () -> Void = {}

    @FocusState private var emailFocused: Bool
    @FocusState private var codeFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var trimmedEmail: String {
        email.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: DS.s4) {
            switch step {
            case .email:
                emailStep
            case .code:
                codeStep
            }

            if let problem {
                Notice(text: problem, icon: "circle-alert", tone: .danger)
            }
        }
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .onChange(of: step) { _, next in
            if next == .code {
                emailFocused = false
                codeFocused = true
            } else {
                codeFocused = false
            }
        }
    }

    private var emailStep: some View {
        VStack(alignment: .leading, spacing: DS.s4) {
            VStack(alignment: .leading, spacing: DS.s1) {
                Text("Workspace account")
                    .font(Theme.screenTitle)
                    .foregroundStyle(Theme.ink)
                    .accessibilityAddTraits(.isHeader)
                Text("Use the same account as on your Mac.")
                    .font(Theme.secondary)
                    .foregroundStyle(Theme.muted)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            SurfaceCard(padding: DS.s4) {
                VStack(alignment: .leading, spacing: DS.s2) {
                    Text("Email address")
                        .font(Theme.micro)
                        .foregroundStyle(Theme.muted)
                    TextField("name@company.com", text: $email)
                        .font(Theme.body)
                        .foregroundStyle(Theme.ink)
                        .textContentType(.emailAddress)
                        .keyboardType(.emailAddress)
                        .submitLabel(.send)
                        .focused($emailFocused)
                        .onSubmit(onSendCode)
                        .accessibilityLabel("Email address")
                        .recessedField(focused: emailFocused)
                        .onTapGesture { emailFocused = true }
                }
            }

            VStack(spacing: DS.s2) {
                Button(action: onSendCode) {
                    LoadingLabel(
                        title: "Send code",
                        loadingTitle: "Sending code…",
                        isLoading: busy == .sendingCode
                    )
                }
                .buttonStyle(PrimaryAction(isLoading: busy == .sendingCode))
                .disabled(busy != nil || trimmedEmail.isEmpty)

                Button("I have a code", action: onHaveCode)
                    .buttonStyle(QuietAction())
                    .frame(maxWidth: .infinity)
                    .disabled(busy != nil || trimmedEmail.isEmpty)
            }
        }
    }

    private var codeStep: some View {
        VStack(alignment: .leading, spacing: DS.s4) {
            VStack(alignment: .leading, spacing: DS.s1) {
                Text("Enter verification code")
                    .font(Theme.screenTitle)
                    .foregroundStyle(Theme.ink)
                    .accessibilityAddTraits(.isHeader)
                Text("Code sent to \(trimmedEmail)")
                    .font(Theme.secondary)
                    .foregroundStyle(Theme.muted)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            SurfaceCard(padding: DS.s4) {
                VStack(alignment: .leading, spacing: DS.s3) {
                    HStack(spacing: DS.s2) {
                        Text("Verification code")
                            .font(Theme.micro)
                            .foregroundStyle(Theme.muted)
                        Spacer(minLength: DS.s2)
                        Button("Change email", action: onChangeEmail)
                            .font(Theme.meta.weight(.semibold))
                            .foregroundStyle(Theme.accent)
                            .frame(minHeight: DS.minTap, alignment: .trailing)
                            .contentShape(Rectangle())
                            .buttonStyle(.plain)
                            .padding(.vertical, -DS.s2)
                            .disabled(busy != nil)
                    }
                    FourDigitCodeField(code: $code, isFocused: $codeFocused)
                }
            }

            VStack(spacing: DS.s2) {
                Button(action: onVerifyCode) {
                    LoadingLabel(
                        title: "Sign in",
                        loadingTitle: "Signing in…",
                        isLoading: busy == .signingIn
                    )
                }
                .buttonStyle(PrimaryAction(isLoading: busy == .signingIn))
                .disabled(busy != nil || code.count < 4)

                Button(action: onSendCode) {
                    LoadingLabel(
                        title: "Resend code",
                        loadingTitle: "Sending code…",
                        isLoading: busy == .sendingCode,
                        tint: Theme.accent
                    )
                }
                .buttonStyle(QuietAction())
                .frame(maxWidth: .infinity)
                .disabled(busy != nil)
            }
        }
    }
}

struct SignInSection: View {
    @EnvironmentObject private var model: AppModel
    @Binding var problem: String?
    var onSignedIn: () -> Void

    @State private var step: SignInForm.Step = .email
    @State private var email = ""
    @State private var code = ""
    @State private var busy: SignInForm.BusyState?
    @State private var lastAutoSubmittedCode: String?

    var body: some View {
        SignInForm(
            step: step,
            email: $email,
            code: $code,
            busy: busy,
            problem: problem,
            onSendCode: sendCode,
            onHaveCode: {
                problem = nil
                step = .code
            },
            onVerifyCode: verifyCode,
            onChangeEmail: {
                problem = nil
                code = ""
                lastAutoSubmittedCode = nil
                step = .email
            }
        )
        .onChange(of: email) {
            lastAutoSubmittedCode = nil
        }
        .onChange(of: code) {
            let digits = String(code.filter { $0.isASCII && $0.isNumber }.prefix(4))
            if digits != code {
                code = digits
                return
            }
            if step == .code, digits.count == 4, busy == nil, problem == nil, lastAutoSubmittedCode != digits {
                lastAutoSubmittedCode = digits
                verifyCode()
            }
        }
        .onChange(of: model.gatewayURL) {
            clearFields()
        }
    }

    private func clearFields() {
        step = .email
        email = ""
        code = ""
        lastAutoSubmittedCode = nil
        problem = nil
    }

    private func sendCode() {
        let trimmedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard busy == nil, !trimmedEmail.isEmpty else { return }
        busy = .sendingCode
        problem = nil
        Task {
            defer { busy = nil }
            do {
                guard let gateway = model.gateway else {
                    problem = "Unlock your iPhone and try again."
                    return
                }
                try await gateway.requestSignInLink(email: trimmedEmail)
                step = .code
                lastAutoSubmittedCode = nil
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
        busy = .signingIn
        problem = nil
        Task {
            defer { busy = nil }
            do {
                try await model.signIn(email: trimmedEmail, code: cleanCode)
                clearFields()
                onSignedIn()
            } catch GatewayError.status(401) {
                code = ""
                lastAutoSubmittedCode = nil
                problem = "Code invalid or expired. Resend for a new one."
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
            ScrollView {
                VStack(alignment: .leading, spacing: DS.s5) {
                    SignInSection(problem: $problem) {
                        dismiss()
                    }
                    GatewaySection()
                }
                .padding(.horizontal, DS.s5)
                .padding(.vertical, DS.s4)
                .edithContentWidth()
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Theme.paper.ignoresSafeArea())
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
