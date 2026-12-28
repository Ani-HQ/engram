import AVFoundation
import Combine
import Foundation
import Speech

/// Push-to-talk supplies an editable draft. Sending is always a separate user action.
@MainActor
final class VoiceSteerService: ObservableObject {
    @Published private(set) var isStarting = false
    @Published private(set) var isRecording = false
    @Published private(set) var isFinishing = false
    @Published private(set) var transcript = ""
    @Published private(set) var audioLevel: Float = 0
    @Published private(set) var errorMessage: String?

    private var attempt: UUID?
    private var capture: MicrophoneCapture?
    private var recognizer: SFSpeechRecognizer?
    private var recognition: SFSpeechRecognitionTask?
    private var timeout: Task<Void, Never>?
    private var interruption: AnyCancellable?

    func start() async {
        guard !isStarting, !isRecording, !Task.isCancelled else { return }
        cancel()
        let id = UUID()
        attempt = id
        isStarting = true
        defer {
            if attempt == id { isStarting = false }
        }

        let speech = await Self.speechPermission()
        guard attempt == id, !Task.isCancelled else { return }
        guard speech == .authorized else {
            finish("Speech recognition is unavailable. Check Settings or type your message.")
            return
        }
        guard let recognizer = SFSpeechRecognizer(), recognizer.isAvailable,
              recognizer.supportsOnDeviceRecognition else {
            finish("On-device dictation isn’t available for this language. Type your message instead.")
            return
        }
        let microphone = await AVAudioApplication.requestRecordPermission()
        // The press may have ended while either permission sheet was on screen.
        guard attempt == id, !Task.isCancelled else { return }
        guard microphone else {
            finish("Allow microphone access in Settings or type your message.")
            return
        }

        let audio = MicrophoneCapture()
        audio.onLevel = { @Sendable [weak self] level in
            Task { @MainActor in
                guard let self, self.attempt == id else { return }
                // Smooth rise/fall for fluid 120 Hz Metal ribbon motion.
                self.audioLevel = self.audioLevel * 0.55 + level * 0.45
            }
        }
        capture = audio
        do {
            try audio.start()
        } catch {
            finish("Couldn’t start the microphone. Try again or type your message.")
            return
        }
        isRecording = true
        interruption = NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
            .sink { [weak self] _ in
                Task { @MainActor in
                    guard let self, self.attempt == id else { return }
                    self.finish("Recording was interrupted. Review your message or try again.")
                }
            }
        self.recognizer = recognizer
        recognition = recognizer.recognitionTask(with: audio.request) { @Sendable [weak self] result, error in
            let text = result?.bestTranscription.formattedString
            let final = result?.isFinal == true
            let failed = error != nil
            Task { @MainActor in
                guard let self, self.attempt == id else { return }
                if let text, !text.isEmpty { self.transcript = text }
                if final {
                    self.finish(self.transcript.isEmpty ? "No speech detected. Try again or type your message." : nil)
                } else if failed {
                    self.finish("Dictation stopped. Try again or type your message.")
                }
            }
        }
        // Bound recording even if a gesture is interrupted without an end event.
        timeout = Task { [weak self] in
            try? await Task.sleep(for: .seconds(55))
            guard !Task.isCancelled, self?.attempt == id else { return }
            self?.stop()
        }
    }

    func stop() {
        if isStarting {
            cancel()
            return
        }
        guard isRecording, let id = attempt else { return }
        stopMicrophone()
        // Accept the final transcription after release without leaving the microphone open.
        isFinishing = true
        timeout?.cancel()
        timeout = Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled, let self, self.attempt == id else { return }
            self.finish(self.transcript.isEmpty ? "No speech detected. Try again or type your message." : nil)
        }
    }

    func cancel() {
        finish(nil)
        transcript = ""
    }

    private func stopMicrophone() {
        interruption = nil
        capture?.stop()
        capture = nil
        isRecording = false
        audioLevel = 0
    }

    private func finish(_ message: String?) {
        attempt = nil
        timeout?.cancel()
        timeout = nil
        stopMicrophone()
        recognition?.cancel()
        recognition = nil
        recognizer = nil
        isStarting = false
        isFinishing = false
        errorMessage = message
    }

    private static func speechPermission() async -> SFSpeechRecognizerAuthorizationStatus {
        let status = SFSpeechRecognizer.authorizationStatus()
        guard status == .notDetermined else { return status }
        return await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { @Sendable status in continuation.resume(returning: status) }
        }
    }
}

/// One engine and one tap per press. The audio callback never touches UI state.
private final class MicrophoneCapture {
    let request = SFSpeechAudioBufferRecognitionRequest()
    var onLevel: (@Sendable (Float) -> Void)?
    private let session = AVAudioSession.sharedInstance()
    private let engine = AVAudioEngine()
    private var active = false
    private var tapped = false

    func start() throws {
        try session.setCategory(.record, mode: .measurement)
        try session.setActive(true)
        active = true
        guard session.isInputAvailable else { throw CaptureError.noInput }
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else { throw CaptureError.noInput }
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        let levelHandler = onLevel
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [request] buffer, _ in
            request.append(buffer)
            if let levelHandler, let channel = buffer.floatChannelData?[0] {
                let count = Int(buffer.frameLength)
                if count > 0 {
                    var sum: Float = 0
                    let stride = max(1, count / 128)
                    var samples = 0
                    var i = 0
                    while i < count {
                        let s = channel[i]
                        sum += s * s
                        samples += 1
                        i += stride
                    }
                    let rms = sqrt(sum / Float(max(1, samples)))
                    let normalized = min(1.0, max(0.0, (rms * 14.0)))
                    levelHandler(normalized)
                }
            }
        }
        tapped = true
        engine.prepare()
        try engine.start()
    }

    func stop() {
        guard active else { return }
        active = false
        engine.stop()
        if tapped { engine.inputNode.removeTap(onBus: 0) }
        request.endAudio()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
    }

    deinit { stop() }

    private enum CaptureError: Error { case noInput }
}
