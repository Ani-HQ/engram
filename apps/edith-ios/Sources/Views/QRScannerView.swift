import AVFoundation
import SwiftUI
import UIKit

/// Shared pairing status card used by both `QRPairFlowSheet` and `PairDeviceView`
/// so connecting, waiting, and accepted states follow one cohesive visual grammar.
struct PairingStatusCard: View {
    let title: String
    let subtitle: String
    var detail: String? = nil
    var metadata: [(String, String)] = []
    var statusLabel: String? = nil
    var icon: String = "link"
    var tone: StatusTone = .accent
    var showSpinner: Bool = false
    var loaderText: String? = nil
    var footnote: String? = nil

    var body: some View {
        GeometryReader { proxy in
            ScrollView {
                VStack(spacing: 0) {
                    SurfaceCard(padding: DS.s6) {
                        VStack(spacing: DS.s4) {
                            IconTile(icon, size: DS.markXL, tone: tone, iconSize: 24, isLoading: showSpinner)

                            if let statusLabel {
                                StatusPill(label: statusLabel, tone: tone, compact: true)
                            }

                            VStack(spacing: DS.s2) {
                                Text(title)
                                    .font(Theme.sectionTitle)
                                    .foregroundStyle(Theme.ink)
                                    .multilineTextAlignment(.center)
                                Text(subtitle)
                                    .font(Theme.secondary)
                                    .foregroundStyle(Theme.muted)
                                    .lineSpacing(2)
                                    .multilineTextAlignment(.center)
                                    .fixedSize(horizontal: false, vertical: true)
                                if let detail {
                                    Text(detail)
                                        .font(Theme.meta)
                                        .foregroundStyle(Theme.ink3)
                                        .multilineTextAlignment(.center)
                                        .fixedSize(horizontal: false, vertical: true)
                                        .padding(.top, DS.s1)
                                }
                            }

                            if !metadata.isEmpty {
                                InsetDivider()
                                VStack(spacing: DS.s2) {
                                    ForEach(Array(metadata.enumerated()), id: \.offset) { _, row in
                                        KeyValueRow(label: row.0, value: row.1, axis: .horizontal)
                                    }
                                }
                            }

                            if let loaderText {
                                InsetDivider()
                                    .padding(.vertical, DS.s1)
                                Text(loaderText)
                                    .font(Theme.secondary)
                                    .foregroundStyle(Theme.muted)
                                    .multilineTextAlignment(.center)
                            }
                        }
                        .frame(maxWidth: .infinity)
                    }
                    if let footnote {
                        Text(footnote)
                            .font(Theme.meta)
                            .foregroundStyle(Theme.muted)
                            .multilineTextAlignment(.center)
                            .padding(.top, DS.s4)
                            .padding(.horizontal, DS.s4)
                    }
                }
                .padding(.horizontal, DS.s5)
                .padding(.vertical, DS.s6)
                .edithContentWidth(480)
                .frame(minHeight: proxy.size.height)
            }
        }
        .background(Theme.paper.ignoresSafeArea())
    }
}

struct QRPairFlowSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss

    private enum Stage: Equatable {
        case scanning
        case connecting
        case confirming(offerId: String, hostName: String)
        case confirmedSignedIn(HostBinding)
        case manual
        case failed(String)
    }

    @State private var stage: Stage = .scanning
    @State private var authorization = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var cameraUnavailable = false
    @State private var code = ""
    @State private var pendingClaim: PendingPairingClaim?
    @State private var busy = false
    @FocusState private var codeFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var showImmersiveCamera: Bool {
        if case .scanning = stage {
            return authorization == .authorized && !cameraUnavailable
        }
        return false
    }

    var body: some View {
        NavigationStack {
            Group {
                switch stage {
                case .scanning:
                    QRCameraBody(
                        authorization: $authorization,
                        cameraUnavailable: $cameraUnavailable,
                        onCode: { value in
                            handleScanned(value)
                        },
                        onManualEntry: {
                            stage = .manual
                            codeFocused = true
                        },
                        onClose: {
                            pendingClaim = nil
                            dismiss()
                        }
                    )
                case .connecting:
                    PairingStatusCard(
                        title: "Connecting to your Mac…",
                        subtitle: "Securing connection…",
                        showSpinner: true
                    )
                case .confirming(_, let hostName):
                    PairingStatusCard(
                        title: "Confirm on your Mac",
                        subtitle: "Choose Confirm pairing in Edith.",
                        metadata: [("Computer", hostName)],
                        icon: "link",
                        tone: .accent,
                        showSpinner: true,
                        loaderText: "Waiting for Mac confirmation…"
                    )
                case .confirmedSignedIn(let binding):
                    PairingStatusCard(
                        title: "Confirm on your Mac",
                        subtitle: "Check the name, then choose Confirm pairing.",
                        metadata: [("Computer", binding.friendlyDisplayName), ("This iPhone", binding.label)],
                        statusLabel: "Code accepted",
                        icon: "link",
                        tone: .success
                    )
                case .manual:
                    QRManualEntryView(
                        code: $code,
                        busy: busy,
                        codeFocused: $codeFocused,
                        onConnect: { submit(code) },
                        onScanQR: { stage = .scanning }
                    )
                case .failed(let message):
                    failedBody(message: message)
                }
            }
            .navigationTitle(navigationTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(showImmersiveCamera ? .hidden : .visible, for: .navigationBar)
            .toolbar {
                if case .confirmedSignedIn = stage {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                    }
                } else {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") {
                            pendingClaim = nil
                            dismiss()
                        }
                        .disabled(busy)
                    }
                }
            }
            .task(id: pendingClaim?.offerId) {
                guard let claim = pendingClaim else { return }
                await pollClaim(claim)
            }
        }
        .tint(Theme.accent)
        .interactiveDismissDisabled(busy)
    }

    private var navigationTitle: String {
        switch stage {
        case .scanning: "Scan QR code"
        case .connecting: "Connecting…"
        case .confirming, .confirmedSignedIn: "Confirm on Mac"
        case .manual: "Enter pairing code"
        case .failed: "Pairing issue"
        }
    }

    private func failedBody(message: String) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DS.s5) {
                Notice(text: message, icon: "triangle-alert", tone: .danger)

                Button {
                    stage = .scanning
                } label: {
                    HStack(spacing: DS.s2) {
                        Image(systemName: "qrcode.viewfinder")
                        Text("Scan again")
                    }
                }
                .buttonStyle(PrimaryAction())

                Button("Enter code manually") {
                    stage = .manual
                    codeFocused = true
                }
                .buttonStyle(SecondaryAction())
            }
            .padding(.horizontal, DS.s5)
            .padding(.vertical, DS.s6)
            .edithContentWidth(480)
        }
        .background(Theme.paper.ignoresSafeArea())
    }

    private func handleScanned(_ raw: String) {
        guard let parsed = GatewayClient.parsePairingCode(raw) else {
            UINotificationFeedbackGenerator().notificationOccurred(.error)
            stage = .failed("That QR code isn’t an Edith pairing code.")
            return
        }
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        code = parsed
        submit(parsed)
    }

    private func submit(_ rawCode: String) {
        let trimmed = rawCode.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !busy, !trimmed.isEmpty else { return }
        busy = true
        codeFocused = false
        stage = .connecting
        Task {
            defer { busy = false }
            do {
                if model.gateway?.workspaceName != nil {
                    try await model.pair(trimmed)
                    if let host = model.activeHost {
                        code = ""
                        stage = .confirmedSignedIn(host)
                    } else {
                        dismiss()
                    }
                } else {
                    let claim = try await model.claimPairing(trimmed)
                    code = ""
                    pendingClaim = claim
                    stage = .confirming(offerId: claim.offerId, hostName: claim.binding.friendlyDisplayName)
                }
            } catch GatewayError.status(401) {
                var signOutIssue: String?
                do { try model.signOut() } catch { signOutIssue = friendlyUserError(error) }
                stage = .failed(signOutIssue ?? "Session expired. Scan a new code or sign in.")
            } catch GatewayError.status(409) {
                stage = .failed("Code expired or used. On your Mac, open Phone & devices › Show QR code for a new one.")
            } catch {
                stage = .failed(friendlyUserError(error))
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
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    pendingClaim = nil
                    dismiss()
                    return
                }
            } catch is CancellationError {
                return
            } catch GatewayError.status(409), GatewayError.status(401) {
                if pendingClaim?.offerId == claim.offerId {
                    pendingClaim = nil
                    stage = .failed("Code expired or used. On your Mac, open Phone & devices › Show QR code for a new one.")
                }
                return
            } catch let error as URLError where error.code != .cancelled && transientFailures < 5 {
                transientFailures += 1
            } catch let error as URLError where error.code == .cancelled {
                return
            } catch {
                if pendingClaim?.offerId == claim.offerId {
                    pendingClaim = nil
                    stage = .failed(friendlyUserError(error))
                }
                return
            }
            do {
                try await Task.sleep(for: .milliseconds(1000))
            } catch {
                return
            }
        }
    }
}

struct QRScannerSheet: View {
    @Environment(\.dismiss) private var dismiss
    let onCode: (String) -> Void
    var onManualEntry: (() -> Void)? = nil

    @State private var authorization = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var cameraUnavailable = false

    private var showImmersiveCamera: Bool {
        authorization == .authorized && !cameraUnavailable
    }

    var body: some View {
        NavigationStack {
            QRCameraBody(
                authorization: $authorization,
                cameraUnavailable: $cameraUnavailable,
                onCode: { value in
                    if GatewayClient.parsePairingCode(value) != nil {
                        UINotificationFeedbackGenerator().notificationOccurred(.success)
                    } else {
                        UINotificationFeedbackGenerator().notificationOccurred(.error)
                    }
                    onCode(value)
                    dismiss()
                },
                onManualEntry: onManualEntry.map { handler in
                    {
                        handler()
                        dismiss()
                    }
                },
                onClose: { dismiss() }
            )
            .navigationTitle("Scan QR code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(showImmersiveCamera ? .hidden : .visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
        .tint(Theme.accent)
    }
}

// MARK: - Shared Camera Viewfinder, Manual Entry & Fallback

struct QRManualEntryView: View {
    @Binding var code: String
    let busy: Bool
    var codeFocused: FocusState<Bool>.Binding
    let onConnect: () -> Void
    let onScanQR: () -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DS.s5) {
                Text("On your Mac: Edith menu bar › Phone & devices › Show QR code")
                    .font(Theme.secondary)
                    .foregroundStyle(Theme.muted)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)

                SurfaceCard(padding: DS.s4) {
                    VStack(alignment: .leading, spacing: DS.s2) {
                        Text("One-time pairing code")
                            .font(Theme.micro)
                            .foregroundStyle(Theme.muted)
                        SecureField("One-time code", text: $code)
                            .font(Theme.mono)
                            .foregroundStyle(Theme.ink)
                            .textContentType(.oneTimeCode)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .privacySensitive()
                            .focused(codeFocused)
                            .onSubmit(onConnect)
                            .recessedField(focused: codeFocused.wrappedValue)
                            .onTapGesture { codeFocused.wrappedValue = true }
                    }
                }

                Button(action: onConnect) {
                    LoadingLabel(
                        title: "Connect",
                        loadingTitle: "Connecting…",
                        isLoading: busy
                    )
                }
                .buttonStyle(PrimaryAction(isLoading: busy))
                .disabled(code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy)

                Button(action: onScanQR) {
                    HStack(spacing: DS.s2) {
                        Image(systemName: "qrcode.viewfinder")
                        Text("Scan QR code")
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(QuietAction())
            }
            .padding(.horizontal, DS.s5)
            .padding(.vertical, DS.s4)
            .edithContentWidth()
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Theme.paper.ignoresSafeArea())
    }
}

/// Pure camera viewfinder chrome overlaid on either the live camera feed or a test backdrop.
struct QRViewfinderChrome: View {
    var onManualEntry: (() -> Void)?
    let onClose: () -> Void

    private let cutoutSize: CGFloat = 248
    private let cutoutRadius: CGFloat = 28

    var body: some View {
        ZStack {
            GeometryReader { proxy in
                let center = CGPoint(x: proxy.size.width / 2, y: proxy.size.height / 2 - 20)
                ZStack {
                    Theme.cameraScrim
                    RoundedRectangle(cornerRadius: cutoutRadius, style: .continuous)
                        .frame(width: cutoutSize, height: cutoutSize)
                        .position(center)
                        .blendMode(.destinationOut)
                }
                .compositingGroup()
                .allowsHitTesting(false)

                QRCornerBrackets(cornerRadius: cutoutRadius, armLength: 32)
                    .stroke(
                        Theme.cameraBracket,
                        style: StrokeStyle(lineWidth: 4, lineCap: .round, lineJoin: .round)
                    )
                    .frame(width: cutoutSize, height: cutoutSize)
                    .position(center)
                    .allowsHitTesting(false)
            }
            .ignoresSafeArea()

            VStack(spacing: 0) {
                HStack {
                    Button(action: onClose) {
                        Glyph("x", size: DS.iconMD)
                            .foregroundStyle(Theme.cameraInk)
                            .frame(width: DS.minTap, height: DS.minTap)
                            .background(Theme.cameraChromeFill, in: Circle())
                            .overlay {
                                Circle()
                                    .strokeBorder(Theme.cameraChromeStroke, lineWidth: DS.hairline)
                            }
                    }
                    .buttonStyle(TactilePressStyle(pressedBackground: Theme.cameraChromePress, cornerRadius: DS.rPill, scale: 0.94))
                    .accessibilityLabel("Cancel")

                    Spacer()

                    Text("Scan QR code")
                        .font(Theme.rowTitle)
                        .foregroundStyle(Theme.cameraInk)
                        .padding(.horizontal, DS.s4)
                        .padding(.vertical, DS.s2)
                        .background(Theme.cameraChromeFill, in: Capsule())
                        .overlay {
                            Capsule()
                                .strokeBorder(Theme.cameraChromeStroke, lineWidth: DS.hairline)
                        }

                    Spacer()

                    Color.clear
                        .frame(width: DS.minTap, height: DS.minTap)
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, DS.s4)
                .padding(.top, DS.s3)

                Spacer()

                VStack(spacing: DS.s3) {
                    Text("Point at the QR code on your Mac")
                        .font(Theme.rowTitle)
                        .foregroundStyle(Theme.cameraInk)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, DS.s4)
                        .padding(.vertical, DS.s3)
                        .background(
                            Theme.cameraPromptFill,
                            in: RoundedRectangle(cornerRadius: DS.rPanel, style: .continuous)
                        )
                        .overlay {
                            RoundedRectangle(cornerRadius: DS.rPanel, style: .continuous)
                                .strokeBorder(Theme.cameraChromeStroke, lineWidth: DS.hairline)
                        }

                    if let onManualEntry {
                        Button(action: onManualEntry) {
                            Text("Enter code manually")
                                .font(Theme.secondary.weight(.semibold))
                                .foregroundStyle(Theme.cameraInk)
                                .padding(.horizontal, DS.s5)
                                .frame(minHeight: DS.minTap)
                                .background(Theme.cameraChromeFill, in: Capsule())
                                .overlay {
                                    Capsule()
                                        .strokeBorder(Theme.cameraChromeStroke, lineWidth: DS.hairline)
                                }
                        }
                        .buttonStyle(TactilePressStyle(pressedBackground: Theme.cameraChromePress, cornerRadius: DS.rPill))
                    }
                }
                .padding(.horizontal, DS.s5)
                .padding(.bottom, DS.s8)
            }
        }
    }
}

struct QRFallbackCard: View {
    let title: String
    let message: String
    var showSettings: Bool = false
    var onManualEntry: (() -> Void)? = nil

    @Environment(\.openURL) private var openURL

    var body: some View {
        GeometryReader { proxy in
            ScrollView {
                SurfaceCard(padding: DS.s6) {
                    VStack(spacing: DS.s4) {
                        IconTile(systemImage: "qrcode.viewfinder", size: DS.markXL, tone: .neutral)

                        VStack(spacing: DS.s2) {
                            Text(title)
                                .font(Theme.sectionTitle)
                                .foregroundStyle(Theme.ink)
                                .multilineTextAlignment(.center)
                            Text(message)
                                .font(Theme.secondary)
                                .foregroundStyle(Theme.muted)
                                .lineSpacing(2)
                                .multilineTextAlignment(.center)
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        VStack(spacing: DS.s2) {
                            if showSettings, let url = URL(string: UIApplication.openSettingsURLString) {
                                Button("Open Settings") { openURL(url) }
                                    .buttonStyle(PrimaryAction())
                            }
                            if let onManualEntry {
                                Button("Enter code manually", action: onManualEntry)
                                    .buttonStyle(SecondaryAction())
                            }
                        }
                        .padding(.top, DS.s1)
                    }
                    .frame(maxWidth: .infinity)
                }
                .padding(.horizontal, DS.s5)
                .padding(.vertical, DS.s6)
                .edithContentWidth(460)
                .frame(minHeight: proxy.size.height)
            }
        }
        .background(Theme.paper.ignoresSafeArea())
    }
}

private struct QRCameraBody: View {
    @Binding var authorization: AVAuthorizationStatus
    @Binding var cameraUnavailable: Bool
    let onCode: (String) -> Void
    var onManualEntry: (() -> Void)?
    let onClose: () -> Void
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        ZStack {
            Theme.paper.ignoresSafeArea()
            switch authorization {
            case .authorized:
                if cameraUnavailable {
                    QRFallbackCard(
                        title: "Camera unavailable",
                        message: "Enter the code manually.",
                        onManualEntry: onManualEntry
                    )
                } else {
                    ZStack {
                        QRScannerRepresentable(
                            onCode: onCode,
                            onUnavailable: { cameraUnavailable = true }
                        )
                        .ignoresSafeArea()

                        QRViewfinderChrome(onManualEntry: onManualEntry, onClose: onClose)
                    }
                }
            case .notDetermined:
                Theme.cameraBackdrop
                    .ignoresSafeArea()
                    .task {
                        let granted = await AVCaptureDevice.requestAccess(for: .video)
                        authorization = granted ? .authorized : .denied
                    }
            case .denied, .restricted:
                QRFallbackCard(
                    title: "Camera access needed",
                    message: "Allow camera access, or enter the code.",
                    showSettings: true,
                    onManualEntry: onManualEntry
                )
            @unknown default:
                QRFallbackCard(
                    title: "Camera unavailable",
                    message: "Enter the code shown on your Mac.",
                    onManualEntry: onManualEntry
                )
            }
        }
        .onChange(of: scenePhase) { _, next in
            guard next == .active else { return }
            let latest = AVCaptureDevice.authorizationStatus(for: .video)
            if latest != authorization {
                authorization = latest
                if latest == .authorized { cameraUnavailable = false }
            }
        }
    }
}

private struct QRCornerBrackets: Shape {
    let cornerRadius: CGFloat
    let armLength: CGFloat

    func path(in rect: CGRect) -> Path {
        let r = min(cornerRadius, min(rect.width, rect.height) / 2)
        let arm = max(armLength, r + 4)
        var path = Path()

        // Top-left
        path.move(to: CGPoint(x: rect.minX, y: rect.minY + arm))
        path.addLine(to: CGPoint(x: rect.minX, y: rect.minY + r))
        path.addArc(center: CGPoint(x: rect.minX + r, y: rect.minY + r),
                    radius: r, startAngle: .degrees(180), endAngle: .degrees(270), clockwise: false)
        path.addLine(to: CGPoint(x: rect.minX + arm, y: rect.minY))

        // Top-right
        path.move(to: CGPoint(x: rect.maxX - arm, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.maxX - r, y: rect.minY))
        path.addArc(center: CGPoint(x: rect.maxX - r, y: rect.minY + r),
                    radius: r, startAngle: .degrees(270), endAngle: .degrees(0), clockwise: false)
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.minY + arm))

        // Bottom-right
        path.move(to: CGPoint(x: rect.maxX, y: rect.maxY - arm))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - r))
        path.addArc(center: CGPoint(x: rect.maxX - r, y: rect.maxY - r),
                    radius: r, startAngle: .degrees(0), endAngle: .degrees(90), clockwise: false)
        path.addLine(to: CGPoint(x: rect.maxX - arm, y: rect.maxY))

        // Bottom-left
        path.move(to: CGPoint(x: rect.minX + arm, y: rect.maxY))
        path.addLine(to: CGPoint(x: rect.minX + r, y: rect.maxY))
        path.addArc(center: CGPoint(x: rect.minX + r, y: rect.maxY - r),
                    radius: r, startAngle: .degrees(90), endAngle: .degrees(180), clockwise: false)
        path.addLine(to: CGPoint(x: rect.minX, y: rect.maxY - arm))

        return path
    }
}

private struct QRScannerRepresentable: UIViewControllerRepresentable {
    let onCode: (String) -> Void
    let onUnavailable: () -> Void

    func makeUIViewController(context: Context) -> QRScannerController {
        let controller = QRScannerController()
        controller.onCode = onCode
        controller.onUnavailable = onUnavailable
        return controller
    }

    func updateUIViewController(_ uiViewController: QRScannerController, context: Context) {}

    static func dismantleUIViewController(_ uiViewController: QRScannerController, coordinator: ()) {
        uiViewController.stopSession()
    }
}

private final class QRScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCode: ((String) -> Void)?
    var onUnavailable: (() -> Void)?

    private let session = AVCaptureSession()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var didEmit = false
    private let sessionQueue = DispatchQueue(label: "computer.ani.edith.ios.qr")

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(Theme.cameraBackdrop)
        guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else {
            DispatchQueue.main.async { [weak self] in self?.onUnavailable?() }
            return
        }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else {
            DispatchQueue.main.async { [weak self] in self?.onUnavailable?() }
            return
        }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        output.metadataObjectTypes = [.qr]

        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
        previewLayer = preview

        sessionQueue.async { [weak self] in
            self?.session.startRunning()
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        stopSession()
    }

    func stopSession() {
        sessionQueue.async { [weak self] in
            if self?.session.isRunning == true {
                self?.session.stopRunning()
            }
        }
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard !didEmit,
              let object = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let value = object.stringValue,
              !value.isEmpty else { return }
        didEmit = true
        sessionQueue.async { [weak self] in
            self?.session.stopRunning()
        }
        onCode?(value)
    }
}
