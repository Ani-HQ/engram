import SwiftUI

/// Renders structured conversation, tool-call, thinking, diff, and system cards
/// for non-PTY (`NativeRpc` and `ObservedHook`) sessions.
struct TranscriptView: View {
    let items: [TranscriptItem]
    var presentations: [String: MessagePresentation] = [:]
    var onAppearItem: ((TranscriptItem) -> Void)? = nil

    var body: some View {
        LazyVStack(alignment: .leading, spacing: DS.s3) {
            ForEach(items) { item in
                TranscriptCard(
                    item: item,
                    presentation: presentations[item.id],
                    onAppearItem: onAppearItem
                )
            }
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
        VStack(alignment: .leading, spacing: DS.s2) {
            HStack(spacing: DS.s1) {
                Glyph("user", size: 12)
                    .foregroundStyle(Theme.accent)
                Text(item.title ?? "User")
                    .font(Theme.micro.weight(.semibold))
                    .foregroundStyle(Theme.accent)
                    .lineLimit(1)
            }
            RichMarkdownView(item.body, compact: true, structuredKv: false)
        }
        .padding(DS.s4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.accentTint, in: RoundedRectangle(cornerRadius: DS.rCard, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DS.rCard, style: .continuous)
                .strokeBorder(Theme.accent.opacity(0.24), lineWidth: DS.hairline)
        }
        .padding(.leading, DS.s6)
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

private struct AssistantTranscriptCard: View {
    let item: TranscriptItem
    var presentation: MessagePresentation? = nil

    var body: some View {
        SurfaceCard(
            background: Theme.surface,
            borderColor: Theme.line,
            cornerRadius: DS.rCard,
            padding: DS.s4
        ) {
            VStack(alignment: .leading, spacing: DS.s2) {
                if let title = item.title {
                    Text(title)
                        .font(Theme.micro.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                }
                RichMarkdownView(item.body, presentation: presentation)
            }
        }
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
                HStack(alignment: .center, spacing: DS.s3) {
                    Glyph(iconName, size: DS.iconSM)
                        .foregroundStyle(iconColor)

                    VStack(alignment: .leading, spacing: DS.s0_5) {
                        HStack(spacing: DS.s2) {
                            Text(item.title ?? defaultTitle)
                                .font(Theme.secondary.weight(.semibold))
                                .foregroundStyle(item.isError ? Theme.danger : Theme.ink)
                                .lineLimit(1)
                            if item.isError {
                                StatusPill(label: "Error", tone: .danger, dot: false, compact: true)
                            }
                        }
                        if let previewLine {
                            Text(previewLine)
                                .font(Theme.monoSmall)
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }

                    Spacer(minLength: DS.s2)

                    Glyph(isExpanded ? "chevron-down" : "chevron-right", size: DS.iconSM)
                        .foregroundStyle(Theme.muted)
                }
                .padding(.horizontal, DS.s4)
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
                    Spacer(minLength: DS.s2)
                    Glyph(isExpanded ? "chevron-down" : "chevron-right", size: DS.iconSM)
                        .foregroundStyle(Theme.muted)
                }
                .padding(.horizontal, DS.s3)
                .frame(maxWidth: .infinity, minHeight: DS.minTap, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(TactilePressStyle(cornerRadius: DS.rControl))
            .accessibilityLabel("\(item.title ?? "Thinking"), \(isExpanded ? "expanded" : "collapsed")")
            .accessibilityHint(isExpanded ? "Collapses reasoning" : "Expands reasoning")

            if isExpanded && !item.body.isEmpty {
                InsetDivider(color: Theme.lineSoft)
                RichMarkdownView(item.body, compact: true, structuredKv: false)
                    .padding(DS.s3)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surfaceInset, in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                .strokeBorder(Theme.lineSoft, lineWidth: DS.hairline)
        }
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
