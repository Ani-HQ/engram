import AVFoundation
import SwiftUI
import UIKit

struct QRPairFlowSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    private enum Stage: Equatable {
        case scanning
        case connecting
        case confirming(offerId: String, hostID: String)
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

    var body: some View {
        NavigationStack {
            Group {
                switch stage {
                case .scanning:
                    cameraBody
                case .connecting:
                    statusCard(
                        title: "Connecting to your Mac…",
                        subtitle: "Exchanging secure pairing keys.",
                        showSpinner: true
                    )
                case .confirming(_, let hostID):
                    statusCard(
                        title: "Confirm on your Mac",
                        subtitle: "Click “Confirm & Connect” on the notification on \(hostID). You’ll be signed in and connected automatically.",
                        showSpinner: true
                    )
                case .confirmedSignedIn(let binding):
                    Form {
                        Section {
                            Label {
                                Text("Confirm on your Mac").font(.headline)
                            } icon: {
                                Glyph("link", size: 20).foregroundStyle(Theme.accent)
                            }
                            Text("Click “Confirm & Connect” on the notification on \(binding.hostID) to finish connecting \(binding.label).")
                        }
                        .listRowBackground(Theme.surface)
                    }
                    .scrollContentBackground(.hidden)
                    .background(Theme.paper)
                case .manual:
                    manualBody
                case .failed(let message):
                    Form {
                        Section {
                            Notice(text: message)
                                .listRowBackground(Theme.paper)
                                .listRowInsets(EdgeInsets())
                            Button {
                                stage = .scanning
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: "qrcode.viewfinder")
                                    Text("Scan again")
                                }
                            }
                            .buttonStyle(PrimaryAction())
                            Button("Enter code manually") {
                                stage = .manual
                                codeFocused = true
                            }
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(Theme.accent)
                            .frame(maxWidth: .infinity, minHeight: 44)
                        }
                        .listRowBackground(Theme.surface)
                    }
                    .scrollContentBackground(.hidden)
                    .background(Theme.paper)
                }
            }
            .navigationTitle(navigationTitle)
            .navigationBarTitleDisplayMode(.inline)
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

    private var cameraBody: some View {
        ZStack {
            Theme.paper.ignoresSafeArea()
            switch authorization {
            case .authorized:
                if cameraUnavailable {
                    cameraFallback(
                        title: "Camera unavailable",
                        message: "Camera unavailable on this device. Enter the pairing code manually."
                    )
                } else {
                    QRScannerRepresentable(
                        onCode: { value in
                            UINotificationFeedbackGenerator().notificationOccurred(.success)
                            handleScanned(value)
                        },
                        onUnavailable: { cameraUnavailable = true }
                    )
                    .ignoresSafeArea()
                    VStack {
                        Spacer()
                        RoundedRectangle(cornerRadius: 20, style: .continuous)
                            .strokeBorder(Color.white.opacity(0.9), lineWidth: 2.5)
                            .frame(width: 240, height: 240)
                        Spacer()
                        Text("Point at the QR code in Edith on your Mac")
                            .font(.callout.weight(.medium))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 10)
                            .background(Color.black.opacity(0.65), in: Capsule())
                        Button("Enter code manually") {
                            stage = .manual
                            codeFocused = true
                        }
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(Color.black.opacity(0.45), in: Capsule())
                        .padding(.top, 10)
                        Spacer().frame(height: 36)
                    }
                }
            case .notDetermined:
                InlineLoader("Requesting camera access…", centered: true)
                    .task {
                        let granted = await AVCaptureDevice.requestAccess(for: .video)
                        authorization = granted ? .authorized : .denied
                    }
            case .denied, .restricted:
                cameraFallback(
                    title: "Camera access needed",
                    message: "Allow camera access in Settings to scan the pairing QR code from your Mac, or enter the code manually.",
                    showSettings: true
                )
            @unknown default:
                cameraFallback(
                    title: "Camera unavailable",
                    message: "Enter the pairing code shown in Edith on your Mac."
                )
            }
        }
    }

    private func cameraFallback(title: String, message: String, showSettings: Bool = false) -> some View {
        VStack(spacing: 16) {
            Image(systemName: "qrcode.viewfinder")
                .font(.system(size: 44))
                .foregroundStyle(Theme.muted)
            Text(title).font(.headline)
            Text(message)
                .font(.callout)
                .foregroundStyle(Theme.muted)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 32)
            if showSettings, let url = URL(string: UIApplication.openSettingsURLString) {
                Button("Open Settings") { openURL(url) }
                    .buttonStyle(PrimaryAction())
                    .padding(.horizontal, 32)
            }
            Button("Enter code manually") {
                stage = .manual
                codeFocused = true
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(Theme.accent)
            .frame(minHeight: 44)
        }
    }

    private var manualBody: some View {
        Form {
            Section {
                Text("Open Edith in the Mac menu bar and choose “Pair Phone”, then enter the code below.")
                    .foregroundStyle(Theme.muted)
                SecureField("One-time code", text: $code)
                    .font(.body.monospaced())
                    .textContentType(.oneTimeCode)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .privacySensitive()
                    .focused($codeFocused)
                    .onSubmit { submit(code) }
                Button { submit(code) } label: {
                    HStack(spacing: 10) {
                        if busy {
                            ProgressView()
                                .controlSize(.small)
                                .tint(Theme.accentInk)
                            Text("Connecting…")
                        } else {
                            Text("Connect")
                        }
                    }
                }
                .buttonStyle(PrimaryAction())
                .disabled(code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy)
                Button {
                    stage = .scanning
                } label: {
                    Label("Scan QR code", systemImage: "qrcode.viewfinder")
                        .foregroundStyle(Theme.accent)
                }
            }
            .listRowBackground(Theme.surface)
        }
        .scrollDismissesKeyboard(.interactively)
        .scrollContentBackground(.hidden)
        .background(Theme.paper)
    }

    private func statusCard(title: String, subtitle: String, showSpinner: Bool) -> some View {
        ZStack {
            Theme.paper.ignoresSafeArea()
            VStack(spacing: 16) {
                if showSpinner {
                    ProgressView()
                        .controlSize(.large)
                        .tint(Theme.accent)
                }
                Text(title)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(Theme.ink)
                    .multilineTextAlignment(.center)
                Text(subtitle)
                    .font(.callout)
                    .foregroundStyle(Theme.muted)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 28)
            }
            .padding(24)
        }
    }

    private func handleScanned(_ raw: String) {
        guard let parsed = GatewayClient.parsePairingCode(raw) else {
            stage = .failed("That QR code isn’t an Edith pairing code.")
            return
        }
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
                    stage = .confirming(offerId: claim.offerId, hostID: claim.binding.hostID)
                }
            } catch GatewayError.status(401) {
                try? model.signOut()
                stage = .failed("Your session expired. Scan a fresh QR code from your Mac.")
            } catch GatewayError.status(409) {
                stage = .failed("That pairing code expired or was already used. Open Pair Phone on your Mac and scan a fresh QR code.")
            } catch {
                stage = .failed(gatewayProblem(error))
            }
        }
    }

    private func pollClaim(_ claim: PendingPairingClaim) async {
        while !Task.isCancelled, pendingClaim?.offerId == claim.offerId {
            do {
                let confirmed = try await model.completePairingExchange(claim)
                if confirmed {
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    pendingClaim = nil
                    dismiss()
                    return
                }
            } catch GatewayError.status(409), GatewayError.status(401) {
                if pendingClaim?.offerId == claim.offerId {
                    pendingClaim = nil
                    stage = .failed("That pairing code expired. Open Pair Phone on your Mac and scan a fresh QR code.")
                }
                return
            } catch {
                // Retry transient network errors while waiting for Mac confirmation.
            }
            try? await Task.sleep(for: .milliseconds(1000))
        }
    }
}

struct QRScannerSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    let onCode: (String) -> Void
    var onManualEntry: (() -> Void)? = nil

    @State private var authorization = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var cameraUnavailable = false

    var body: some View {
        NavigationStack {
            ZStack {
                Theme.paper.ignoresSafeArea()
                switch authorization {
                case .authorized:
                    if cameraUnavailable {
                        fallbackView(
                            title: "Camera unavailable",
                            message: "Camera unavailable on this device. Enter the code manually."
                        )
                    } else {
                        QRScannerRepresentable(
                            onCode: { value in
                                UINotificationFeedbackGenerator().notificationOccurred(.success)
                                onCode(value)
                                dismiss()
                            },
                            onUnavailable: { cameraUnavailable = true }
                        )
                        .ignoresSafeArea()
                        VStack {
                            Spacer()
                            RoundedRectangle(cornerRadius: 20, style: .continuous)
                                .strokeBorder(Color.white.opacity(0.9), lineWidth: 2.5)
                                .frame(width: 240, height: 240)
                                .background(Color.clear)
                            Spacer()
                            Text("Point at the QR code in Edith on your Mac")
                                .font(.callout.weight(.medium))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 16)
                                .padding(.vertical, 10)
                                .background(Color.black.opacity(0.65), in: Capsule())
                            if let onManualEntry {
                                Button("Enter code manually") {
                                    onManualEntry()
                                    dismiss()
                                }
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 8)
                                .background(Color.black.opacity(0.45), in: Capsule())
                                .padding(.top, 10)
                            }
                            Spacer().frame(height: 36)
                        }
                    }
                case .notDetermined:
                    InlineLoader("Requesting camera access…", centered: true)
                        .task {
                            let granted = await AVCaptureDevice.requestAccess(for: .video)
                            authorization = granted ? .authorized : .denied
                        }
                case .denied, .restricted:
                    fallbackView(
                        title: "Camera access needed",
                        message: "Allow camera access in Settings to scan the pairing QR code from your Mac, or enter the code manually.",
                        showSettings: true
                    )
                @unknown default:
                    fallbackView(
                        title: "Camera unavailable",
                        message: "Enter the pairing code shown in Edith on your Mac."
                    )
                }
            }
            .navigationTitle("Scan QR code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
        .tint(Theme.accent)
    }

    private func fallbackView(title: String, message: String, showSettings: Bool = false) -> some View {
        VStack(spacing: 16) {
            Image(systemName: "qrcode.viewfinder")
                .font(.system(size: 44))
                .foregroundStyle(Theme.muted)
            Text(title).font(.headline)
            Text(message)
                .font(.callout)
                .foregroundStyle(Theme.muted)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 32)
            if showSettings, let url = URL(string: UIApplication.openSettingsURLString) {
                Button("Open Settings") { openURL(url) }
                    .buttonStyle(PrimaryAction())
                    .padding(.horizontal, 32)
            }
            if let onManualEntry {
                Button("Enter code manually") {
                    onManualEntry()
                    dismiss()
                }
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Theme.accent)
                .frame(minHeight: 44)
            }
        }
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
        view.backgroundColor = .black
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
