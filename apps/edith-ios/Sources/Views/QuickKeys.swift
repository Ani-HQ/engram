import SwiftUI
import UIKit

/// Terminal key pad. Two rows on regular widths, three on compact widths.
/// Enter and Ctrl-C are kept apart.
struct QuickKeyPad: View {
    let enabled: Bool
    let onKey: (QuickKey) -> Void

    private static let regular: [[QuickKey]] = [
        [.escape, .up, .down, .yes, .no, .enter],
        [.controlC, .tab, .shiftTab, .left, .right]
    ]
    private static let compact: [[QuickKey]] = [
        [.escape, .up, .down, .enter],
        [.tab, .shiftTab, .left, .right],
        [.controlC, .yes, .no]
    ]

    var body: some View {
        ViewThatFits(in: .horizontal) {
            layout(Self.regular)
            layout(Self.compact)
        }
        .padding(.horizontal, DS.s4)
        .padding(.top, DS.s2)
    }

    private func layout(_ rows: [[QuickKey]]) -> some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            ForEach(rows.indices, id: \.self) { index in
                HStack(spacing: DS.s2) {
                    ForEach(rows[index]) { key in
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onKey(key)
                        } label: {
                            Text(key.label)
                                .font(Theme.mono.weight(.medium))
                                .foregroundStyle(enabled ? (key == .controlC ? Theme.danger : Theme.ink) : Theme.muted)
                                .lineLimit(1)
                                .fixedSize()
                                .padding(.horizontal, DS.s3)
                                .frame(minWidth: DS.minTap, maxWidth: .infinity, minHeight: DS.minTap)
                                .contentShape(RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
                        }
                        .buttonStyle(KeycapButtonStyle(writable: enabled))
                        .disabled(!enabled)
                        .accessibilityLabel(key.accessibilityLabel)
                    }
                }
            }
        }
    }
}

struct KeycapButtonStyle: ButtonStyle {
    let writable: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let pressed = configuration.isPressed && writable
        configuration.label
            .background(
                writable ? (pressed ? Theme.pressBg : Theme.surface) : Theme.surfaceInset,
                in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
            )
            .overlay {
                RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                    .strokeBorder(
                        writable ? (pressed ? Theme.hairlineStrong : Theme.line) : Theme.lineSoft,
                        lineWidth: DS.hairline
                    )
            }
            .tactilePress(isPressed: pressed)
            .animation(reduceMotion ? nil : DS.fast, value: pressed)
    }
}

/// Compact strip shown instead of a dead key wall when the Mac has not
/// granted Terminal keyboard (PTY_WRITE) to this iPhone.
struct TerminalLockStrip: View {
    var refreshing = false
    var errorMessage: String? = nil
    let onRefresh: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: DS.s1) {
            HStack(spacing: DS.s2) {
                Glyph("lock", size: DS.iconSM)
                    .foregroundStyle(Theme.muted)
                Text("Enable Terminal keyboard on your Mac")
                    .font(Theme.meta)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: DS.s2)
                Button(action: onRefresh) {
                    ZStack {
                        Text("Refresh")
                            .opacity(refreshing ? 0 : 1)
                            .accessibilityHidden(refreshing)
                        EdithPixelLoader(variant: .dots, size: .md, tint: Theme.accent, pose: refreshing ? .live : .still)
                            .opacity(refreshing ? 1 : 0)
                    }
                }
                .buttonStyle(QuietAction())
                .disabled(refreshing)
                .accessibilityLabel(refreshing ? "Refreshing permissions" : "Refresh")
                .accessibilityHint("Checks for updated permission status.")
            }
            if let errorMessage {
                Text(friendlyUserCopy(errorMessage))
                    .font(Theme.micro)
                    .foregroundStyle(Theme.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, DS.s4)
        .padding(.vertical, DS.s1)
        .accessibilityElement(children: .contain)
    }
}

/// Quiet one-line state for the terminal controls area.
struct TerminalStatusStrip: View {
    let text: String
    var glyph: String? = nil
    var loading = false

    var body: some View {
        HStack(spacing: DS.s2) {
            if loading {
                EdithPixelLoader(variant: .dots, size: .sm, tint: Theme.accent)
            } else if let glyph {
                Glyph(glyph, size: DS.iconSM).foregroundStyle(Theme.muted)
            }
            Text(text)
                .font(Theme.meta)
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, DS.s4)
        .frame(minHeight: DS.minTap)
        .accessibilityElement(children: .combine)
    }
}

/// Bottom controls for a live terminal: keys and composer when writable,
/// otherwise the lock strip, reconnecting or exited state.
struct TerminalControls: View {
    let session: LiveSession
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var relay: EdithRelaySession
    @State private var refreshing = false
    @State private var refreshError: String?

    private var writable: Bool { relay.permits(.pty(Data()), in: session) }
    private var draftKey: String { model.composerDraftKey(sessionID: session.id, epoch: session.epoch) }

    var body: some View {
        if session.status == "Exited" {
            TerminalStatusStrip(text: "Session ended on your Mac.", glyph: "square")
        } else if relay.state != .connected {
            TerminalStatusStrip(text: "Reconnecting to your Mac…", loading: true)
        } else if writable {
            VStack(spacing: 0) {
                QuickKeyPad(enabled: true) { key in
                    Task { await model.send(.pty(key.bytes), to: session) }
                }
                SteerBar(
                    title: "Type in terminal",
                    enabled: true,
                    terminal: true,
                    initialDraft: model.spawner.draft(for: session.id),
                    onConsumeInitialDraft: { model.spawner.clearDraft(for: session.id) },
                    externalDraft: Binding(
                        get: { model.composerDraft(for: draftKey) },
                        set: { model.setComposerDraft($0, for: draftKey) }
                    )
                ) { text in
                    guard let bytes = try? PTYInputEncoder.submission(text) else { return false }
                    return await model.send(.pty(bytes), to: session)
                }
            }
        } else {
            TerminalLockStrip(refreshing: refreshing, errorMessage: refreshError) {
                refreshing = true
                refreshError = nil
                Task {
                    refreshError = await model.refreshCapabilities()
                    refreshing = false
                }
            }
        }
    }
}
