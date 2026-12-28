import SwiftUI

/// Renders structured conversation, tool-call, thinking, diff, and system cards
/// for non-PTY (`NativeRpc` and `ObservedHook`) sessions.
struct TranscriptView: View {
    let items: [TranscriptItem]
    var presentations: [String: MessagePresentation] = [:]
    var canSteer: Bool = false
    var onAppearItem: ((TranscriptItem) -> Void)? = nil
    var onSendQueuedNow: ((String, String) -> Void)? = nil
    var onCancelQueued: ((String) -> Void)? = nil

    private var pairedSteerState: (statusBySuffix: [String: TranscriptItem], pairedStatusIDs: Set<String>) {
        var statuses: [String: TranscriptItem] = [:]
        for item in items where item.role == .system && item.id.hasPrefix("steer-status-") {
            let suffix = String(item.id.dropFirst("steer-status-".count))
            if !suffix.isEmpty {
                statuses[suffix] = item
            }
        }
        var pairedIDs = Set<String>()
        for item in items where item.role == .user && item.id.hasPrefix("steer-") {
            let suffix = String(item.id.dropFirst("steer-".count))
            if let status = statuses[suffix] {
                pairedIDs.insert(status.id)
            }
        }
        return (statuses, pairedIDs)
    }

    var body: some View {
        let pairing = pairedSteerState
        LazyVStack(alignment: .leading, spacing: DS.s3) {
            ForEach(items) { item in
                if pairing.pairedStatusIDs.contains(item.id) {
                    EmptyView()
                } else if item.role == .user,
                          item.id.hasPrefix("steer-"),
                          let suffix = Optional(String(item.id.dropFirst("steer-".count))),
                          let statusItem = pairing.statusBySuffix[suffix] {
                    QueuedSteerCard(
                        userItem: item,
                        statusItem: statusItem,
                        steerID: suffix,
                        canSteer: canSteer,
                        onSendNow: onSendQueuedNow,
                        onCancel: onCancelQueued
                    )
                } else {
                    TranscriptCard(
                        item: item,
                        presentation: presentations[item.id],
                        onAppearItem: onAppearItem
                    )
                }
            }
        }
    }
}

enum QueuedSteerVisualState: Equatable {
    case queued
    case sending
    case sent
    case cancelled
    case error

    static func classify(_ status: TranscriptItem) -> QueuedSteerVisualState {
        let titleLower = (status.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let bodyLower = status.body.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if titleLower == "cancelled" || bodyLower == "cancelled" || bodyLower.hasPrefix("cancelled") {
            return .cancelled
        }
        if status.isError
            || bodyLower.contains("failed")
            || bodyLower.contains("timed out")
            || bodyLower.contains("could not") {
            return .error
        }
        if bodyLower.contains("sending now")
            || bodyLower.contains("delivering to")
            || bodyLower.contains("resuming session") {
            return .sending
        }
        if bodyLower.contains("queued")
            || bodyLower.contains("waiting for") {
            return .queued
        }
        return .sent
    }
}

struct QueuedSteerCard: View {
    let userItem: TranscriptItem
    let statusItem: TranscriptItem
    let steerID: String
    var canSteer: Bool = false
    var onSendNow: ((String, String) -> Void)? = nil
    var onCancel: ((String) -> Void)? = nil

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var state: QueuedSteerVisualState {
        QueuedSteerVisualState.classify(statusItem)
    }

    private var borderColor: Color {
        switch state {
        case .queued: Theme.warning.opacity(0.45)
        case .sending: Theme.accent.opacity(0.45)
        case .error: Theme.danger.opacity(0.45)
        case .sent, .cancelled: Theme.line
        }
    }

    private var headerHint: String {
        let lower = statusItem.body.lowercased()
        switch state {
        case .queued:
            return lower.contains("still queued") ? "Waiting for active turn" : "Next tool turn"
        case .sending:
            return "Delivering now"
        case .error:
            return "Delivery failed"
        case .sent, .cancelled:
            return ""
        }
    }

    private var showsStatusDetail: Bool {
        switch state {
        case .error:
            return !statusItem.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .queued:
            return statusItem.body.lowercased().contains("still queued")
        default:
            return false
        }
    }

    var body: some View {
        switch state {
        case .sent:
            VStack(alignment: .trailing, spacing: DS.s1) {
                UserTranscriptCard(item: userItem)
                HStack(spacing: DS.s1) {
                    Spacer(minLength: DS.s8)
                    Glyph("circle-check", size: 11)
                        .foregroundStyle(Theme.success)
                    Text(statusItem.body)
                        .font(Theme.micro)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                }
                .padding(.trailing, DS.s1)
            }
            .frame(maxWidth: .infinity, alignment: .trailing)

        case .cancelled:
            VStack(alignment: .trailing, spacing: DS.s1) {
                UserTranscriptCard(item: userItem)
                    .opacity(0.55)
                HStack(spacing: DS.s1) {
                    Spacer(minLength: DS.s8)
                    Glyph("circle-x", size: 11)
                        .foregroundStyle(Theme.muted)
                    Text("Cancelled")
                        .font(Theme.micro)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                }
                .padding(.trailing, DS.s1)
            }
            .frame(maxWidth: .infinity, alignment: .trailing)

        case .queued, .sending, .error:
            HStack(spacing: 0) {
                Spacer(minLength: DS.s4)
                VStack(alignment: .leading, spacing: 0) {
                    HStack(alignment: .center, spacing: DS.s2) {
                        switch state {
                        case .queued:
                            StatusPill(
                                label: "Queued",
                                tone: .warning,
                                dot: true,
                                pulsing: !reduceMotion,
                                compact: true
                            )
                        case .sending:
                            StatusPill(
                                label: "Sending now",
                                tone: .accent,
                                dot: false,
                                loading: true,
                                compact: true
                            )
                        case .error:
                            StatusPill(
                                label: "Needs retry",
                                tone: .danger,
                                icon: "circle-alert",
                                dot: false,
                                compact: true
                            )
                        default:
                            EmptyView()
                        }

                        Spacer(minLength: DS.s2)

                        Text(headerHint)
                            .font(Theme.micro)
                            .foregroundStyle(state == .error ? Theme.danger : Theme.muted)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .padding(.horizontal, DS.s3)
                    .padding(.top, DS.s3)
                    .padding(.bottom, DS.s2)

                    VStack(alignment: .leading, spacing: DS.s1) {
                        RichMarkdownView(userItem.body, compact: true, structuredKv: false)
                        if showsStatusDetail {
                            Text(statusItem.body)
                                .font(Theme.micro)
                                .foregroundStyle(state == .error ? Theme.danger : Theme.warning)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.horizontal, DS.s4)
                    .padding(.bottom, DS.s3)
                    .frame(maxWidth: .infinity, alignment: .leading)

                    InsetDivider(color: borderColor.opacity(0.5))

                    if state == .sending {
                        HStack(spacing: DS.s2) {
                            EdithPixelLoader(
                                variant: .dots,
                                size: .sm,
                                tint: Theme.accent,
                                pose: reduceMotion ? .still : .live
                            )
                            Text(statusItem.body)
                                .font(Theme.meta.weight(.medium))
                                .foregroundStyle(Theme.accent)
                                .lineLimit(1)
                                .truncationMode(.tail)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, DS.s3)
                        .padding(.vertical, DS.s2)
                        .frame(minHeight: DS.minTap)
                    } else if canSteer, onSendNow != nil || onCancel != nil {
                        HStack(spacing: DS.s2) {
                            if let onCancel {
                                Button {
                                    EdithHaptics.selection()
                                    onCancel(steerID)
                                } label: {
                                    Text("Cancel")
                                        .font(Theme.secondary.weight(.medium))
                                        .foregroundStyle(Theme.muted)
                                        .lineLimit(1)
                                        .padding(.horizontal, DS.s3)
                                        .frame(minHeight: 34)
                                        .background(Theme.surfaceInset, in: Capsule())
                                        .overlay {
                                            Capsule()
                                                .strokeBorder(Theme.line, lineWidth: DS.hairline)
                                        }
                                        .contentShape(Capsule())
                                }
                                .buttonStyle(TactilePressStyle(pressedBackground: Theme.pressBg, cornerRadius: DS.rPill, scale: 0.97))
                                .accessibilityLabel("Cancel queued message")
                            }

                            Spacer(minLength: DS.s2)

                            if let onSendNow {
                                Button {
                                    EdithHaptics.impact(1)
                                    onSendNow(steerID, userItem.body)
                                } label: {
                                    HStack(spacing: 5) {
                                        Glyph("arrow-up", size: 13)
                                        Text(state == .error ? "Retry now" : "Send now")
                                            .font(Theme.secondary.weight(.semibold))
                                            .lineLimit(1)
                                    }
                                    .foregroundStyle(Theme.accentInk)
                                    .padding(.horizontal, DS.s3)
                                    .frame(minHeight: 34)
                                    .background(Theme.accent, in: Capsule())
                                    .contentShape(Capsule())
                                }
                                .buttonStyle(TactilePressStyle(pressedBackground: Theme.accentPress, cornerRadius: DS.rPill, scale: 0.97))
                                .accessibilityLabel(state == .error ? "Retry sending message now" : "Send queued message now")
                            }
                        }
                        .padding(.horizontal, DS.s3)
                        .padding(.vertical, DS.s2)
                    } else {
                        HStack(spacing: DS.s1) {
                            Glyph("info", size: 11)
                                .foregroundStyle(Theme.muted)
                            Text("Queued on host")
                                .font(Theme.micro)
                                .foregroundStyle(Theme.muted)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, DS.s3)
                        .padding(.vertical, DS.s2)
                    }
                }
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: DS.rPanel, style: .continuous))
                .clipShape(RoundedRectangle(cornerRadius: DS.rPanel, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: DS.rPanel, style: .continuous)
                        .strokeBorder(borderColor, lineWidth: DS.borderWidth)
                }
                .shadow(color: Theme.shadowColor.opacity(0.65), radius: 8, x: 0, y: 2)
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
        }
    }
}

private struct TranscriptCard: View {
    let item: TranscriptItem
    var presentation: MessagePresentation? = nil
    var onAppearItem: ((TranscriptItem) -> Void)? = nil

    var body: some View {
        switch item.role {
        case .user:
            UserTranscriptCard(item: item)
        case .assistant:
            AssistantTranscriptCard(item: item, presentation: presentation)
                .onAppear { onAppearItem?(item) }
        case .toolUse:
            ToolTranscriptCard(item: item)
        case .toolResult:
            ToolTranscriptCard(item: item)
        case .thinking:
            ThinkingTranscriptCard(item: item)
        case .diff:
            DiffView(patch: item.body, title: item.title)
        case .system:
            SystemTranscriptNote(item: item)
        }
    }
}

private struct UserTranscriptCard: View {
    let item: TranscriptItem

    var body: some View {
        HStack {
            Spacer(minLength: DS.s8)
            RichMarkdownView(item.body, compact: true, structuredKv: false)
                .padding(.horizontal, DS.s4)
                .padding(.vertical, DS.s3)
                .background(Theme.surfaceInset, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .strokeBorder(Theme.lineSoft, lineWidth: DS.hairline)
                }
                .accessibilityLabel("\(item.title ?? "You"): \(item.body)")
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

private struct AssistantTranscriptCard: View {
    let item: TranscriptItem
    var presentation: MessagePresentation? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            if let title = item.title {
                Text(title)
                    .font(Theme.micro.weight(.medium))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
            }
            RichMarkdownView(item.body, presentation: presentation)
        }
        .padding(.horizontal, DS.s1)
        .padding(.vertical, DS.s1)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ToolTranscriptCard: View {
    let item: TranscriptItem
    @State private var isExpanded: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let resultCollapseChars = 180
    private static let resultCollapseLines = 4
    private static let callCollapseChars = 240
    private static let callCollapseLines = 6

    init(item: TranscriptItem) {
        self.item = item
        let lineCount = item.body.reduce(into: 1) { count, ch in
            if ch == "\n" { count += 1 }
        }
        let isLong: Bool
        switch item.role {
        case .toolResult:
            isLong = item.body.count > Self.resultCollapseChars || lineCount > Self.resultCollapseLines
        case .toolUse:
            isLong = item.body.count > Self.callCollapseChars || lineCount > Self.callCollapseLines
        default:
            isLong = true
        }
        _isExpanded = State(initialValue: item.isError || !isLong)
    }

    private var iconName: String {
        if item.isError { return "circle-alert" }
        return item.role == .toolResult ? "circle-check" : "terminal"
    }

    private var iconColor: Color {
        if item.isError { return Theme.danger }
        return item.role == .toolResult ? Theme.success : Theme.muted
    }

    private var defaultTitle: String {
        switch item.role {
        case .toolUse: "Tool call"
        case .toolResult: item.isError ? "Tool error" : "Tool result"
        default: "Tool"
        }
    }

    private var previewLine: String? {
        guard !isExpanded else { return nil }
        let first = item.body
            .split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: true)
            .first
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard let first, !first.isEmpty else { return nil }
        return first
    }

    private var cardBackground: Color {
        item.isError ? Theme.dangerTint : Theme.surface
    }

    private var cardBorder: Color {
        item.isError ? Theme.danger.opacity(0.32) : Theme.line
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                if reduceMotion {
                    isExpanded.toggle()
                } else {
                    withAnimation(DS.springContent) { isExpanded.toggle() }
                }
            } label: {
                HStack(alignment: .center, spacing: DS.s2) {
                    Glyph(iconName, size: DS.iconSM)
                        .foregroundStyle(iconColor)

                    Text(item.title ?? defaultTitle)
                        .font(Theme.secondary.weight(.semibold))
                        .foregroundStyle(item.isError ? Theme.danger : Theme.ink)
                        .lineLimit(1)
                        .layoutPriority(1)

                    if item.isError {
                        StatusPill(label: "Error", tone: .danger, dot: false, compact: true)
                    } else if let previewLine {
                        Text(previewLine)
                            .font(Theme.monoSmall)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Theme.surface, in: RoundedRectangle(cornerRadius: DS.rChip, style: .continuous))
                    }

                    Spacer(minLength: DS.s1)

                    Glyph(isExpanded ? "chevron-down" : "chevron-right", size: DS.iconSM)
                        .foregroundStyle(Theme.muted)
                }
                .padding(.horizontal, DS.s3)
                .padding(.vertical, DS.s2)
                .frame(maxWidth: .infinity, minHeight: DS.minTap, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(TactilePressStyle(cornerRadius: DS.rCard))
            .accessibilityLabel("\(item.title ?? defaultTitle), \(item.isError ? "error, " : "")\(isExpanded ? "expanded" : "collapsed")")
            .accessibilityHint(isExpanded ? "Collapses tool output" : "Expands tool output")

            if isExpanded && !item.body.isEmpty {
                InsetDivider(color: item.isError ? Theme.danger.opacity(0.22) : Theme.lineSoft)
                CodeBlock(
                    text: item.body,
                    label: item.role == .toolUse ? "Command" : "Output",
                    copyable: true,
                    copyAccessibilityLabel: "Copy \(item.title ?? defaultTitle) output",
                    maxHeight: 260,
                    inset: true,
                    wrap: item.role == .toolUse
                )
                .padding(DS.s3)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(cardBackground, in: RoundedRectangle(cornerRadius: DS.rCard, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: DS.rCard, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DS.rCard, style: .continuous)
                .strokeBorder(cardBorder, lineWidth: DS.hairline)
        }
    }
}

private struct ThinkingTranscriptCard: View {
    let item: TranscriptItem
    @State private var isExpanded = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                if reduceMotion {
                    isExpanded.toggle()
                } else {
                    withAnimation(DS.springContent) { isExpanded.toggle() }
                }
            } label: {
                HStack(spacing: DS.s2) {
                    Glyph("brain", size: DS.iconSM)
                        .foregroundStyle(Theme.muted)
                    Text(item.title ?? "Thinking")
                        .font(Theme.meta.weight(.medium))
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                    Glyph(isExpanded ? "chevron-down" : "chevron-right", size: 12)
                        .foregroundStyle(Theme.muted)
                    Spacer(minLength: DS.s2)
                }
                .padding(.horizontal, DS.s1)
                .frame(maxWidth: .infinity, minHeight: DS.minTap, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(item.title ?? "Thinking"), \(isExpanded ? "expanded" : "collapsed")")
            .accessibilityHint(isExpanded ? "Collapses reasoning" : "Expands reasoning")

            if isExpanded && !item.body.isEmpty {
                HStack(alignment: .top, spacing: DS.s3) {
                    RoundedRectangle(cornerRadius: 1, style: .continuous)
                        .fill(Theme.line)
                        .frame(width: 1.5)
                    RichMarkdownView(item.body, compact: true, structuredKv: false)
                        .foregroundStyle(Theme.muted)
                }
                .padding(.leading, DS.s2)
                .padding(.bottom, DS.s2)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct SystemTranscriptNote: View {
    let item: TranscriptItem

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: DS.s1) {
            Glyph(item.isError ? "alert-circle" : "info", size: 11)
                .foregroundStyle(item.isError ? Theme.danger : Theme.muted)
            Text(item.body)
                .font(Theme.micro)
                .foregroundStyle(item.isError ? Theme.danger : Theme.muted)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, DS.s4)
        .padding(.vertical, DS.s1)
        .frame(maxWidth: .infinity, alignment: .center)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(item.isError ? "Error: \(item.body)" : item.body)
    }
}
