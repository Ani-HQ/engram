import SwiftUI

struct PairDeviceView: View {
    var initialCode: String? = nil

    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var code = ""
    @State private var scanningQR = false
    @State private var focusCodeAfterScanner = false
    @State private var didSubmitInitial = false
    @State private var busy = false
    @State private var problem: String?
    @State private var paired: HostBinding?
    @State private var pendingClaim: PendingPairingClaim?
    @FocusState private var codeFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        NavigationStack {
            Group {
                if let claim = pendingClaim {
                    PairingStatusCard(
                        title: "Confirm on your Mac",
                        subtitle: "Choose Confirm pairing in Edith.",
                        metadata: [("Computer", claim.binding.friendlyDisplayName)],
                        icon: "link",
                        tone: .accent,
                        showSpinner: true,
                        loaderText: "Waiting for confirmation…"
                    )
                } else if let paired {
                    PairingStatusCard(
                        title: "Confirm on your Mac",
                        subtitle: "Check the name, then choose Confirm pairing.",
                        detail: paired.relayURL == nil
                            ? "Check your connection settings in Edith on your Mac."
                            : nil,
                        metadata: [("Computer", paired.friendlyDisplayName), ("This iPhone", paired.label)],
                        statusLabel: "Code accepted",
                        icon: "link",
                        tone: .success
                    )
                } else if initialCode != nil, problem == nil {
                    PairingStatusCard(
                        title: "Connecting to your Mac…",
                        subtitle: "Securing connection…",
                        showSpinner: true
                    )
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: DS.s5) {
                            codeSection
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
                }
            }
            .disabled(busy)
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
            .sheet(isPresented: $scanningQR, onDismiss: {
                if focusCodeAfterScanner {
                    focusCodeAfterScanner = false
                    codeFocused = true
                }
            }) {
                QRScannerSheet(
                    onCode: { scanned in
                        if let parsed = GatewayClient.parsePairingCode(scanned) {
                            code = parsed
                            submitPair(with: parsed)
                        } else {
                            problem = "That QR code isn’t an Edith pairing code."
                        }
                    },
                    onManualEntry: {
                        focusCodeAfterScanner = true
                    }
                )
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
        return "Connect a computer"
    }

    private var codeSection: some View {
        VStack(alignment: .leading, spacing: DS.s4) {
            VStack(alignment: .leading, spacing: DS.s1) {
                Text(model.gateway?.workspaceName ?? "Connect your Mac")
                    .font(Theme.screenTitle)
                    .foregroundStyle(Theme.ink)
                    .accessibilityAddTraits(.isHeader)
                Text("On your Mac: Edith menu bar › Phone & devices › Show QR code")
                    .font(Theme.secondary)
                    .foregroundStyle(Theme.muted)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            Button { scanningQR = true } label: {
                HStack(spacing: DS.s2) {
                    Image(systemName: "qrcode.viewfinder")
                    Text("Scan QR code")
                }
            }
            .buttonStyle(PrimaryAction())

            HStack(spacing: DS.s3) {
                InsetDivider(color: Theme.line)
                Text("OR")
                    .font(Theme.monoSmall)
                    .tracking(0.6)
                    .foregroundStyle(Theme.muted)
                InsetDivider(color: Theme.line)
            }
            .accessibilityHidden(true)

            SurfaceCard(padding: DS.s4) {
                VStack(alignment: .leading, spacing: DS.s2) {
                    Text("One-time pairing code")
                        .font(Theme.micro)
                        .foregroundStyle(Theme.muted)
                    HStack(spacing: DS.s2) {
                        SecureField("One-time code", text: $code)
                            .font(Theme.mono)
                            .foregroundStyle(Theme.ink)
                            .textContentType(.oneTimeCode)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .privacySensitive()
                            .focused($codeFocused)
                            .onSubmit { submitPair(with: code) }
                        if !code.isEmpty {
                            Button {
                                code = ""
                            } label: {
                                Glyph("circle-x", size: DS.iconMD)
                                    .foregroundStyle(Theme.muted)
                                    .frame(width: DS.minTap, height: DS.minTap)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Clear code")
                        }
                    }
                    .recessedField(focused: codeFocused, trailingPadding: code.isEmpty ? DS.s3 : 0)
                    .onTapGesture { codeFocused = true }
                }
            }

            Button { submitPair(with: code) } label: {
                LoadingLabel(
                    title: "Connect",
                    loadingTitle: "Connecting…",
                    isLoading: busy
                )
            }
            .buttonStyle(PrimaryAction(isLoading: busy))
            .disabled(blank(code) || busy)

            Text("You’ll confirm on your Mac.")
                .font(Theme.meta)
                .foregroundStyle(Theme.muted)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, DS.s1)
        }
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
                var signOutIssue: String?
                do { try model.signOut() } catch { signOutIssue = friendlyUserError(error) }
                clearFields()
                problem = signOutIssue ?? "Session expired. Scan a new code or sign in."
            } catch GatewayError.status(409) {
                problem = "Use a fresh QR code from your Mac."
            } catch {
                problem = friendlyUserError(error)
            }
        }
    }

    private func pollClaim(_ claim: PendingPairingClaim) async {
        var transientFailures = 0
        while !Task.isCancelled, pendingClaim?.offerId == claim.offerId {
            do {
                let confirmed = try await model.completePairingExchange(claim)
                transientFailures = 0
                if confirmed {
                    pendingClaim = nil
                    dismiss()
                    return
                }
            } catch is CancellationError {
                return
            } catch GatewayError.status(409), GatewayError.status(401) {
                if pendingClaim?.offerId == claim.offerId {
                    pendingClaim = nil
                    problem = "Code expired. On your Mac, open Phone & devices › Show QR code for a new one."
                }
                return
            } catch let error as URLError where error.code != .cancelled && transientFailures < 5 {
                transientFailures += 1
            } catch let error as URLError where error.code == .cancelled {
                return
            } catch {
                if pendingClaim?.offerId == claim.offerId {
                    pendingClaim = nil
                    problem = friendlyUserError(error)
                }
                return
            }
            do {
                try await Task.sleep(for: .milliseconds(1500))
            } catch {
                return
            }
        }
    }
}

/// Keep drafts separate from the active origin. A credential must never be
/// submitted while an edited address is still waiting for confirmation.
/// Tucked inside a collapsed "Advanced" disclosure so normal users never see server URLs.
struct GatewaySection: View {
    @EnvironmentObject private var model: AppModel
    @State private var expanded = false
    @State private var draft = ""
    @State private var editing = false
    @State private var problem: String?
    @FocusState private var hostFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        GroupedListCard {
            DisclosureGroup(isExpanded: $expanded) {
                VStack(spacing: 0) {
                    InsetDivider()
                        .padding(.top, DS.s1)
                    Button {
                        draft = model.gatewayURL
                        problem = nil
                        editing = true
                    } label: {
                        HStack(spacing: DS.s3) {
                            IconTile("link", size: 32, tone: .neutral, iconSize: DS.iconMD)

                            VStack(alignment: .leading, spacing: DS.s0_5) {
                                Text("Server address")
                                    .font(Theme.rowTitle)
                                    .foregroundStyle(Theme.ink)
                                Text(model.gatewayURL)
                                    .font(Theme.meta)
                                    .foregroundStyle(Theme.muted)
                                    .multilineTextAlignment(.leading)
                                    .lineLimit(2)
                            }

                            Spacer(minLength: DS.s2)

                            HStack(spacing: DS.s1) {
                                Text("Edit")
                                    .font(Theme.meta)
                                    .foregroundStyle(Theme.muted)
                                Glyph("chevron-right", size: DS.iconSM)
                                    .foregroundStyle(Theme.muted)
                            }
                        }
                        .padding(.vertical, DS.s3)
                        .frame(minHeight: DS.minTap + 8)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(TactilePressStyle(cornerRadius: DS.rControl))
                }
            } label: {
                Text("Advanced")
                    .font(Theme.secondary.weight(.medium))
                    .foregroundStyle(Theme.muted)
                    .frame(maxWidth: .infinity, minHeight: DS.minTap, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .tint(Theme.muted)
            .padding(.horizontal, DS.s4)
            .padding(.vertical, DS.s1)
        }
        .sheet(isPresented: $editing) {
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: DS.s4) {
                        SurfaceCard(padding: DS.s4) {
                            VStack(alignment: .leading, spacing: DS.s3) {
                                VStack(alignment: .leading, spacing: DS.s2) {
                                    Text("Server address")
                                        .font(Theme.micro)
                                        .foregroundStyle(Theme.muted)
                                    TextField("https://...", text: $draft)
                                        .font(Theme.mono)
                                        .foregroundStyle(Theme.ink)
                                        .keyboardType(.URL)
                                        .textInputAutocapitalization(.never)
                                        .autocorrectionDisabled()
                                        .focused($hostFocused)
                                        .onSubmit(save)
                                        .accessibilityLabel("Server address")
                                        .recessedField(focused: hostFocused)
                                        .onTapGesture { hostFocused = true }
                                }

                                if !isDefaultGateway {
                                    InsetDivider()

                                    Button("Use default server") {
                                        draft = GatewayClient.defaultBaseURL.absoluteString
                                    }
                                    .buttonStyle(QuietAction())
                                    .padding(.horizontal, -DS.s3)
                                }
                            }
                        }

                        Text("Only connect to a server you trust.")
                            .font(Theme.meta)
                            .foregroundStyle(Theme.muted)
                            .lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, DS.s1)

                        if let problem {
                            Notice(text: problem, icon: "circle-alert", tone: .danger)
                        }
                    }
                    .padding(.horizontal, DS.s5)
                    .padding(.vertical, DS.s4)
                    .edithContentWidth()
                }
                .scrollDismissesKeyboard(.interactively)
                .background(Theme.paper.ignoresSafeArea())
                .navigationTitle("Server address")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { editing = false } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save", action: save)
                            .foregroundStyle(canSave ? Theme.accent : Theme.muted.opacity(0.5))
                            .disabled(!canSave)
                    }
                }
            }
            .tint(Theme.accent)
        }
    }

    private var isDefaultGateway: Bool {
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let url = try? GatewayClient.baseURL(trimmed) else { return false }
        return url == GatewayClient.defaultBaseURL
    }

    private var canSave: Bool {
        !(draft == model.gatewayURL && model.gateway != nil)
    }

    private func save() {
        guard canSave else { return }
        do {
            try model.configure(draft)
            editing = false
        } catch { problem = friendlyUserError(error) }
    }
}
