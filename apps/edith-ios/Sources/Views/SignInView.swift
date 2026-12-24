import SwiftUI

struct FourDigitCodeField: View {
    @Binding var code: String
    @FocusState.Binding var isFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var cursorVisible = true

    var body: some View {
        ZStack {
            HStack(spacing: DS.s3) {
                ForEach(0..<4, id: \.self) { index in
                    let digit = digitAt(index)
                    let isActive = isFocused && (index == code.count || (index == 3 && code.count == 4))
                    let hasDigit = digit != nil

                    Text(digit ?? " ")
                        .font(Theme.codeDisplay.monospacedDigit())
                        .foregroundStyle(Theme.ink)
                        .opacity(hasDigit ? 1 : 0)
                        .transition(reduceMotion ? .identity : .scale(scale: 0.85).combined(with: .opacity))
                        .padding(.vertical, DS.s2)
                        .frame(maxWidth: .infinity, minHeight: 64)
                        .background(
                            isActive ? Theme.surface : Theme.surfaceField,
                            in: RoundedRectangle(cornerRadius: DS.rCard, style: .continuous)
                        )
                        .overlay {
                            RoundedRectangle(cornerRadius: DS.rCard, style: .continuous)
                                .strokeBorder(
                                    isActive
                                        ? Theme.accent
                                        : (hasDigit ? Theme.hairlineStrong : Theme.inputBorder),
                                    lineWidth: isActive ? DS.focusWidth : DS.hairline
                                )
                        }
                        .overlay {
                            if !hasDigit && isActive {
                                RoundedRectangle(cornerRadius: 1, style: .continuous)
                                    .fill(Theme.accent)
                                    .frame(width: 18, height: 2.5)
                                    .offset(y: 12)
                                    .opacity(reduceMotion ? 1 : (cursorVisible ? 1 : 0.25))
                            }
                        }
                        .animation(reduceMotion ? nil : DS.fast, value: isActive)
                        .animation(reduceMotion ? nil : DS.springPress, value: digit)
                }
            }
            TextField("", text: $code)
                .keyboardType(.numberPad)
                .textContentType(.oneTimeCode)
                .focused($isFocused)
                .tint(.clear)
                .foregroundStyle(.clear)
                .frame(maxWidth: .infinity, minHeight: 64)
                .contentShape(Rectangle())
                .accessibilityLabel("4-digit verification code")
                .accessibilityValue(code.isEmpty ? "Empty" : code)
        }
        .contentShape(Rectangle())
        .onTapGesture {
            isFocused = true
        }
        .onAppear { updateCursorBlink() }
        .onChange(of: isFocused) { updateCursorBlink() }
        .onChange(of: reduceMotion) { updateCursorBlink() }
    }

    private func digitAt(_ index: Int) -> String? {
        guard index < code.count else { return nil }
        let charIndex = code.index(code.startIndex, offsetBy: index)
        return String(code[charIndex])
    }

    private func updateCursorBlink() {
        if isFocused && !reduceMotion {
            cursorVisible = true
            withAnimation(.easeInOut(duration: 0.7).repeatForever(autoreverses: true)) {
                cursorVisible = false
            }
        } else {
            cursorVisible = true
        }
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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private enum Step { case email, code }

    private var buttonDisabled: Bool {
        busy != nil || blank(email) || (!code.isEmpty && code.count < 4)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: DS.s4) {
            VStack(alignment: .leading, spacing: DS.s1 + 2) {
                Text("Workspace account")
                    .font(Theme.screenTitle)
                    .foregroundStyle(Theme.ink)
                    .accessibilityAddTraits(.isHeader)
                Text("Sign in with the account you use in the Edith menu bar on your Mac.")
                    .font(Theme.secondary)
                    .foregroundStyle(Theme.muted)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            SurfaceCard(padding: DS.s4) {
                VStack(alignment: .leading, spacing: DS.s4) {
                    VStack(alignment: .leading, spacing: DS.s2) {
                        Text("Email address")
                            .font(Theme.micro)
                            .foregroundStyle(Theme.muted)
                        TextField("name@company.com", text: $email)
                            .font(Theme.body)
                            .foregroundStyle(Theme.ink)
                            .textContentType(.emailAddress)
                            .keyboardType(.emailAddress)
                            .submitLabel(code.isEmpty ? .send : .go)
                            .focused($emailFocused)
                            .onSubmit { handlePrimaryAction() }
                            .accessibilityLabel("Email address")
                            .padding(.horizontal, DS.s3)
                            .frame(minHeight: DS.minTap + 4)
                            .background(
                                emailFocused ? Theme.surface : Theme.surfaceField,
                                in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                            )
                            .overlay {
                                RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                                    .strokeBorder(
                                        emailFocused ? Theme.accent : Theme.inputBorder,
                                        lineWidth: emailFocused ? DS.focusWidth : DS.hairline
                                    )
                            }
                            .animation(reduceMotion ? nil : DS.fast, value: emailFocused)
                    }

                    InsetDivider()

                    VStack(alignment: .leading, spacing: DS.s2 + 2) {
                        HStack(spacing: DS.s2) {
                            Text("Verification code")
                                .font(Theme.micro)
                                .foregroundStyle(Theme.muted)
                            Spacer(minLength: DS.s2)
                            if codeSent {
                                StatusPill(label: "Code sent", tone: .success, compact: true)
                                    .transition(reduceMotion ? .identity : .opacity.combined(with: .scale(scale: 0.94)))
                            }
                        }
                        FourDigitCodeField(code: $code, isFocused: $codeFocused)
                        if codeSent && code.isEmpty {
                            Text("Check your inbox for the 4-digit code, or tap Resend code below.")
                                .font(Theme.meta)
                                .foregroundStyle(Theme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .animation(reduceMotion ? nil : DS.springContent, value: codeSent)
                }
            }

            Button { handlePrimaryAction() } label: {
                HStack(spacing: 10) {
                    if busy == .email {
                        ProgressView()
                            .controlSize(.small)
                            .tint(Theme.muted)
                        Text("Sending code…")
                    } else if busy == .code {
                        ProgressView()
                            .controlSize(.small)
                            .tint(Theme.muted)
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

            Text(footerText)
                .font(Theme.meta)
                .foregroundStyle(Theme.muted)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, DS.s1)
        }
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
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
            ScrollView {
                VStack(alignment: .leading, spacing: DS.s5) {
                    SignInSection(problem: $problem) {
                        dismiss()
                    }
                    if let problem {
                        Notice(text: problem, icon: "circle-alert", tone: .danger)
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
