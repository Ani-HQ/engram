import SwiftUI
import UIKit

/// How the cursor cell is drawn. Static in Phase 1 (no blink, Reduce Motion safe).
enum TerminalCursorStyle: Equatable {
    /// Writable: solid `Theme.accent` block with `Theme.accentInk` glyph.
    case writable
    /// Read-only: quiet muted underline on a pressed tint.
    case readOnly
    /// Recovering, exited or reconnecting.
    case hidden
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
    /// Reports the usable text viewport (inside padding) for auto-resize.
    var onViewport: ((CGSize) -> Void)?
    /// The oldest loaded line became visible; page older scrollback.
    var onReachTop: (() -> Void)?

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var atBottom = true

    private static let bottomID = "terminal-live-bottom"
    private var appearance: TerminalAppearance { TerminalAppearance(colorScheme) }
    private var contentVersion: String {
        "\(screen.revision.map(String.init) ?? "-"):\(screen.history.version):\(screen.styles.count)"
    }
    private var fullScreenText: String {
        (screen.history.lines.map(\.text) + screen.lines).joined(separator: "\n")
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

    /// Fixed 44pt header so toggling `sizeLocked` or `recovering` never changes
    /// canvas height or triggers a resize loop.
    private var headerRow: some View {
        HStack(spacing: DS.s2) {
            if sizeLocked {
                StatusPill(label: "Size controlled on Mac", tone: .neutral, icon: "lock", dot: false, compact: true)
                    .accessibilityHint("A terminal on your Mac sets the size. Scroll sideways to see every column.")
            } else {
                Glyph("terminal", size: DS.iconSM)
                    .foregroundStyle(Theme.muted)
                Text("Terminal")
                    .font(Theme.meta.weight(.semibold))
                    .foregroundStyle(Theme.ink)
            }
            Spacer(minLength: DS.s2)
            if screen.revision != nil {
                if recovering {
                    EdithPixelLoader(variant: .dots, size: .sm, tint: Theme.accent)
                } else if !sizeLocked {
                    Text("\(screen.cols)×\(screen.rows)")
                        .font(Theme.monoSmall)
                        .foregroundStyle(Theme.muted)
                        .accessibilityLabel("\(screen.cols) columns by \(screen.rows) rows")
                }
                CopyChip(text: fullScreenText, accessibilityLabel: "Copy terminal text")
            }
        }
        .frame(height: DS.minTap)
    }

    private func placeholder<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content()
            .padding(DS.s3)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(Theme.sunken)
    }

    private var canvas: some View {
        ZStack(alignment: .bottom) {
            ScrollViewReader { proxy in
                ScrollView([.vertical, .horizontal], showsIndicators: true) {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        if screen.supportsTerminalExt && screen.history.canPageOlder {
                            InlineLoader("Loading earlier output…", size: .sm, font: Theme.meta)
                                .padding(.bottom, DS.s1)
                                .onAppear { onReachTop?() }
                        }
                        ForEach(0..<screen.history.count, id: \.self) { index in
                            let line = screen.history[index]
                            row(line.text, runs: line.runs, cursorCell: nil)
                                .id("h\(line.seq)")
                        }
                        ForEach(0..<screen.rows, id: \.self) { index in
                            row(screen.lines[index], runs: screen.styles[index],
                                cursorCell: cursor != .hidden && index == screen.cursorRow ? screen.cursorCol : nil)
                                .id("s\(index)")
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
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Terminal screen")
                .accessibilityValue(screen.lines.suffix(12).joined(separator: "\n"))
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
                    piece.backgroundColor = Theme.pressBg
                    piece.underlineStyle = Text.LineStyle(pattern: .solid, color: Theme.muted)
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
