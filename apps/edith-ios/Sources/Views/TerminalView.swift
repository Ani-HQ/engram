import SwiftUI
import UIKit

/// How the cursor cell is drawn. Static in Phase 1 (no blink, Reduce Motion safe).
enum TerminalCursorStyle: Equatable {
    /// Writable: solid `Theme.accent` block with `Theme.accentInk` glyph.
    case writable
    /// Read-only: quiet muted underline preserving resolved ANSI text contrast.
    case readOnly
    /// Recovering, exited or reconnecting.
    case hidden
}

/// Explicit state for paging older scrollback lines from the host.
enum TerminalScrollbackState: Equatable {
    case idle
    case loading
    case failed(String)
    case exhausted
}

/// Styled terminal screen plus scrollback. Text is the host's SGR-free plain
/// text; colors come from `TerminalExt::Style` runs mapped through
/// `TerminalPalette`. Follows the live bottom until the user scrolls up, then
/// offers "Jump to live".
struct TerminalView: View {
    let screen: TerminalScreen
    var recovering = false
    var cursor: TerminalCursorStyle = .writable
    var sizeLocked = false
    var resizeUnconfirmed = false
    var resizeSendFailed = false
    var scrollbackState: TerminalScrollbackState = .idle
    /// Reports the usable text viewport (inside padding) for auto-resize.
    var onViewport: ((CGSize) -> Void)?
    /// The oldest loaded line became visible; page older scrollback.
    var onReachTop: (() -> Void)?
    /// Retry loading older scrollback after a failure or timeout.
    var onRetryScrollback: (() -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var atBottom = true

    private static let bottomID = "terminal-live-bottom"
    private var appearance: TerminalAppearance { TerminalAppearance(colorScheme) }
    private var contentVersion: String {
        "\(screen.revision.map(String.init) ?? "-"):\(screen.history.version):\(screen.styles.count)"
    }
    private func buildFullScreenText() -> String {
        (screen.history.lines.map(\.text) + screen.lines).joined(separator: "\n")
    }

    /// Stable header height per content-size category, independent of lock/recovery state.
    private var headerHeight: CGFloat {
        dynamicTypeSize.isAccessibilitySize ? max(DS.minTap, 56) : DS.minTap
    }

    var body: some View {
        SurfaceCard(background: Theme.surface, borderColor: Theme.line, cornerRadius: DS.rPanel, padding: 0) {
            VStack(alignment: .leading, spacing: 0) {
                headerRow
                    .padding(.horizontal, DS.s3)
                InsetDivider(color: Theme.lineSoft)
                if screen.revision != nil {
                    canvas
                } else if recovering {
                    placeholder { InlineLoader("Refreshing terminal…") }
                } else {
                    placeholder {
                        Text("Waiting for terminal output…")
                            .font(Theme.secondary)
                            .foregroundStyle(Theme.muted)
                    }
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: DS.rPanel, style: .continuous))
        }
    }

    /// Stable height per Dynamic Type size so toggling `sizeLocked`,
    /// `resizeUnconfirmed`, or `recovering` never changes canvas height.
    private var headerRow: some View {
        HStack(spacing: DS.s2) {
            if sizeLocked {
                if dynamicTypeSize.isAccessibilitySize {
                    StatusPill(label: "Mac size", tone: .neutral, icon: "lock", dot: false, compact: true)
                        .accessibilityLabel("Size controlled on Mac")
                        .accessibilityHint("A terminal on your Mac sets the size. Scroll sideways to see every column.")
                } else {
                    StatusPill(label: "Size controlled on Mac", tone: .neutral, icon: "lock", dot: false, compact: true)
                        .accessibilityHint("A terminal on your Mac sets the size. Scroll sideways to see every column.")
                }
            } else if resizeUnconfirmed {
                if dynamicTypeSize.isAccessibilitySize {
                    StatusPill(label: "Unconfirmed", tone: .warning, icon: "triangle-alert", dot: false, compact: true)
                        .accessibilityLabel("Resize unconfirmed")
                        .accessibilityHint("The Mac has not confirmed the new terminal dimensions yet.")
                } else {
                    StatusPill(label: "Resize unconfirmed", tone: .warning, icon: "triangle-alert", dot: false, compact: true)
                        .accessibilityHint("The Mac has not confirmed the new terminal dimensions yet.")
                }
            } else if resizeSendFailed {
                if dynamicTypeSize.isAccessibilitySize {
                    StatusPill(label: "Resize failed", tone: .danger, icon: "circle-alert", dot: false, compact: true)
                        .accessibilityLabel("Couldn’t send resize")
                        .accessibilityHint("The new terminal dimensions could not be sent to your Mac.")
                } else {
                    StatusPill(label: "Couldn’t send resize", tone: .danger, icon: "circle-alert", dot: false, compact: true)
                        .accessibilityHint("The new terminal dimensions could not be sent to your Mac.")
                }
            } else {
                Glyph("terminal", size: DS.iconSM)
                    .foregroundStyle(Theme.muted)
                Text("Terminal")
                    .font(Theme.meta.weight(.semibold))
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
            }
            Spacer(minLength: DS.s2)
            if screen.revision != nil {
                if recovering {
                    EdithPixelLoader(variant: .dots, size: .sm, tint: Theme.accent)
                        .accessibilityHidden(false)
                        .accessibilityLabel("Refreshing terminal")
                } else if !sizeLocked && !resizeUnconfirmed && !resizeSendFailed {
                    Text("\(screen.cols)×\(screen.rows)")
                        .font(Theme.monoSmall)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                        .accessibilityLabel("\(screen.cols) columns by \(screen.rows) rows")
                }
                CopyChip(textProvider: buildFullScreenText, accessibilityLabel: "Copy terminal text")
            }
        }
        .frame(height: headerHeight)
    }

    private func placeholder<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content()
            .padding(DS.s3)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(Theme.sunken)
    }

    private var canvas: some View {
        let historyLines = screen.history.lines
        return ZStack(alignment: .bottom) {
            ScrollViewReader { proxy in
                ScrollView([.vertical, .horizontal], showsIndicators: true) {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        if screen.supportsTerminalExt && !screen.history.exhausted && screen.history.canPageOlder {
                            scrollbackHeader
                                .padding(.bottom, DS.s1)
                        }
                        ForEach(historyLines, id: \.seq) { line in
                            row(line.text, runs: line.runs, cursorCell: nil)
                                .id("h\(line.seq)")
                                .accessibilityLabel(line.text.isEmpty ? "Blank line" : line.text)
                        }
                        ForEach(0..<screen.rows, id: \.self) { index in
                            row(screen.lines[index], runs: screen.styles[index],
                                cursorCell: cursor != .hidden && index == screen.cursorRow ? screen.cursorCol : nil)
                                .id("s\(index)")
                                .accessibilityLabel(screen.lines[index].isEmpty ? "Blank line" : screen.lines[index])
                        }
                        Color.clear
                            .frame(width: 1, height: 1)
                            .id(Self.bottomID)
                            .onAppear { atBottom = true }
                            .onDisappear { atBottom = false }
                    }
                    .font(Theme.mono)
                    .padding(DS.s2)
                }
                .defaultScrollAnchor(.bottomLeading)
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Terminal screen")
                .background {
                    GeometryReader { geometry in
                        Color.clear
                            .onAppear { report(geometry.size) }
                            .onChange(of: geometry.size) { _, size in report(size) }
                    }
                }
                .onChange(of: contentVersion) {
                    guard atBottom else { return }
                    proxy.scrollTo(Self.bottomID, anchor: .bottomLeading)
                }
                .overlay(alignment: .bottom) {
                    if !atBottom {
                        JumpToLivePill {
                            if reduceMotion {
                                proxy.scrollTo(Self.bottomID, anchor: .bottomLeading)
                            } else {
                                withAnimation(DS.springContent) { proxy.scrollTo(Self.bottomID, anchor: .bottomLeading) }
                            }
                            atBottom = true
                        }
                        .padding(.bottom, DS.s3)
                        .transition(reduceMotion ? .identity : .opacity.combined(with: .move(edge: .bottom)))
                    }
                }
                .animation(reduceMotion ? nil : DS.springContent, value: atBottom)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Theme.sunken)
    }

    @ViewBuilder
    private var scrollbackHeader: some View {
        switch scrollbackState {
        case .loading:
            InlineLoader("Loading earlier output…", size: .sm, font: Theme.meta)
        case .failed(let message):
            HStack(spacing: DS.s2) {
                Glyph("circle-alert", size: DS.iconSM)
                    .foregroundStyle(Theme.warning)
                Text(message)
                    .font(Theme.meta)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(2)
                if let onRetryScrollback {
                    Button("Retry", action: onRetryScrollback)
                        .buttonStyle(QuietAction())
                }
            }
            .accessibilityElement(children: .contain)
        case .exhausted:
            EmptyView()
        case .idle:
            Color.clear
                .frame(width: 1, height: 1)
                .onAppear { onReachTop?() }
                .accessibilityHidden(true)
        }
    }

    private func report(_ size: CGSize) {
        let inset = DS.s2 * 2
        onViewport?(CGSize(width: max(0, size.width - inset), height: max(0, size.height - inset)))
    }

    private func row(_ text: String, runs: [TerminalRun], cursorCell: Int?) -> some View {
        Text(Self.attributed(text: text, runs: runs, cursorCell: cursorCell, cursor: cursor, appearance: appearance))
            .fixedSize()
    }

    static func attributed(text: String, runs: [TerminalRun], cursorCell: Int?,
                           cursor: TerminalCursorStyle, appearance: TerminalAppearance) -> AttributedString {
        let segments = TerminalCellMap.segments(text: text, runs: runs, cursorCell: cursorCell)
        guard !segments.isEmpty else { return AttributedString(" ") }
        var result = AttributedString()
        for segment in segments {
            var piece = AttributedString(segment.text)
            let style = TerminalPalette.resolve(segment.run, appearance)
            piece.foregroundColor = style.foreground.color
            if let background = style.background { piece.backgroundColor = background.color }
            if style.bold { piece.font = Theme.mono.weight(.semibold) }
            if style.underline { piece.underlineStyle = .single }
            if style.strikethrough { piece.strikethroughStyle = .single }
            if segment.isCursor {
                switch cursor {
                case .writable:
                    piece.backgroundColor = Theme.accent
                    piece.foregroundColor = Theme.accentInk
                case .readOnly:
                    // Preserve the resolved contrast-clamped foreground/background pair;
                    // indicate cursor position via a solid underline rather than replacing background.
                    piece.underlineStyle = Text.LineStyle(pattern: .solid, color: style.foreground.color)
                case .hidden:
                    break
                }
            }
            result += piece
        }
        return result
    }
}

/// Floating pill shown while scrolled away from the live bottom of a stream.
struct JumpToLivePill: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: DS.s1) {
                Glyph("arrow-down", size: DS.iconSM)
                Text("Jump to live")
                    .font(Theme.meta.weight(.semibold))
            }
            .foregroundStyle(Theme.accent)
            .padding(.horizontal, DS.s3)
            .frame(minHeight: DS.minTap)
            .background(Theme.surface, in: Capsule())
            .overlay { Capsule().strokeBorder(Theme.accent.opacity(0.28), lineWidth: DS.hairline) }
            .cardElevation(.floating)
            .contentShape(Capsule())
        }
        .buttonStyle(TactilePressStyle(cornerRadius: DS.rPill))
        .accessibilityLabel("Jump to live output")
    }
}
