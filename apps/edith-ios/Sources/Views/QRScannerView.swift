import AVFoundation
import SwiftUI
import UIKit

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
                    ProgressView("Requesting camera access…")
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
