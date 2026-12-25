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
    let sentToEmail: String?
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
                    TextField("", text: $email, prompt: Text(verbatim: "name@company.com").foregroundStyle(Theme.muted))
                        .font(Theme.body)
                        .foregroundStyle(Theme.ink)
                        .textContentType(.emailAddress)
                        .keyboardType(.emailAddress)
                        .submitLabel(.send)
                        .focused($emailFocused)
                        .disabled(busy != nil)
                        .onSubmit(onSendCode)
                        .accessibilityLabel("Email address")
                        .recessedField(focused: emailFocused)
                        .onTapGesture { if busy == nil { emailFocused = true } }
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
                Text(sentToEmail.map { "Code sent to \($0)" } ?? "Enter the 4-digit code from your email.")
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
                        .disabled(busy != nil)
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
    @State private var sentToEmail: String?
    @State private var code = ""
    @State private var busy: SignInForm.BusyState?
    @State private var lastAutoSubmittedCode: String?
    @State private var sendTask: Task<Void, Never>?
    @State private var verifyTask: Task<Void, Never>?
    @State private var attemptID: UUID?

    var body: some View {
        SignInForm(
            step: step,
            sentToEmail: sentToEmail,
            email: $email,
            code: $code,
            busy: busy,
            problem: problem,
            onSendCode: sendCode,
            onHaveCode: {
                problem = nil
                sentToEmail = nil
                step = .code
            },
            onVerifyCode: verifyCode,
            onChangeEmail: {
                cancelTasks()
                problem = nil
                sentToEmail = nil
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
        .onDisappear {
            cancelTasks()
        }
    }

    private func cancelTasks() {
        sendTask?.cancel()
        sendTask = nil
        verifyTask?.cancel()
        verifyTask = nil
        attemptID = nil
        busy = nil
    }

    private func clearFields() {
        cancelTasks()
        step = .email
        email = ""
        sentToEmail = nil
        code = ""
        lastAutoSubmittedCode = nil
        problem = nil
    }

    private func sendCode() {
        let trimmedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard busy == nil, !trimmedEmail.isEmpty else { return }
        let id = UUID()
        let wasOnCodeStep = step == .code
        let gatewaySnapshot = model.gateway
        attemptID = id
        busy = .sendingCode
        problem = nil
        sendTask = Task {
            defer {
                if attemptID == id {
                    busy = nil
                    sendTask = nil
                }
            }
            do {
                guard let gateway = gatewaySnapshot else {
                    if attemptID == id { problem = "Unlock your iPhone and try again." }
                    return
                }
                try await gateway.requestSignInLink(email: trimmedEmail)
                guard !Task.isCancelled, attemptID == id, model.gateway === gateway else { return }
                sentToEmail = trimmedEmail
                step = .code
                lastAutoSubmittedCode = nil
                if wasOnCodeStep {
                    code = ""
                }
            } catch is CancellationError {
                return
            } catch GatewayError.status(404) {
                guard !Task.isCancelled, attemptID == id else { return }
                problem = "No Edith account found for this email."
            } catch {
                guard !Task.isCancelled, attemptID == id else { return }
                problem = gatewayProblem(error)
            }
        }
    }

    private func verifyCode() {
        let trimmedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard busy == nil, !trimmedEmail.isEmpty,
              let cleanCode = GatewayClient.normalizeSignInCode(code) else { return }
        let id = UUID()
        let gatewaySnapshot = model.gateway
        attemptID = id
        busy = .signingIn
        problem = nil
        verifyTask = Task {
            defer {
                if attemptID == id {
                    busy = nil
                    verifyTask = nil
                }
            }
            do {
                try await model.signIn(email: trimmedEmail, code: cleanCode)
                guard !Task.isCancelled, attemptID == id, model.gateway === gatewaySnapshot else { return }
                clearFields()
                onSignedIn()
            } catch is CancellationError {
                return
            } catch GatewayError.status(401) {
                guard !Task.isCancelled, attemptID == id else { return }
                code = ""
                lastAutoSubmittedCode = nil
                problem = "Code invalid or expired. Resend for a new one."
            } catch {
                guard !Task.isCancelled, attemptID == id else { return }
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
