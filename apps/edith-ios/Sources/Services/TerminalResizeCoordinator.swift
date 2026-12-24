import SwiftUI
import UIKit

/// Glyph metrics of `Theme.mono` (footnote, monospaced) at a Dynamic Type size.
struct TerminalFontMetrics: Equatable, Sendable {
    let advance: CGFloat
    let lineHeight: CGFloat

    static func resolve(_ category: UIContentSizeCategory) -> TerminalFontMetrics {
        let font = TerminalFontMetrics.font(category)
        let advance = ("M" as NSString).size(withAttributes: [.font: font]).width
        return TerminalFontMetrics(advance: max(1, advance), lineHeight: max(1, font.lineHeight))
    }

    static func font(_ category: UIContentSizeCategory) -> UIFont {
        let traits = UITraitCollection(preferredContentSizeCategory: category)
        let base = UIFont.preferredFont(forTextStyle: .footnote, compatibleWith: traits)
        let descriptor = base.fontDescriptor.withDesign(.monospaced) ?? base.fontDescriptor
        return UIFont(descriptor: descriptor, size: 0)
    }
}

extension DynamicTypeSize {
    var uiCategory: UIContentSizeCategory {
        switch self {
        case .xSmall: .extraSmall
        case .small: .small
        case .medium: .medium
        case .large: .large
        case .xLarge: .extraLarge
        case .xxLarge: .extraExtraLarge
        case .xxxLarge: .extraExtraExtraLarge
        case .accessibility1: .accessibilityMedium
        case .accessibility2: .accessibilityLarge
        case .accessibility3: .accessibilityExtraLarge
        case .accessibility4: .accessibilityExtraExtraLarge
        case .accessibility5: .accessibilityExtraExtraExtraLarge
        @unknown default: .large
        }
    }
}

/// Fits the host PTY to the phone's terminal viewport with `ControlCmd::Resize`.
/// Debounced, deduplicated per connection, clamped to a mobile range, and only
/// enabled for a writable LivePty. When a local terminal on the Mac holds the
/// size lock, the host keeps its columns: show "Size controlled on Mac" and
/// do not retry until the viewport changes again.
@MainActor
final class TerminalResizeCoordinator: ObservableObject {
    struct Grid: Equatable, Sendable {
        let cols: Int
        let rows: Int
    }

    nonisolated static let columns = 40...160
    nonisolated static let rows = 5...100

    @Published private(set) var sizeLocked = false
    var send: (Grid) async -> Bool = { _ in false }

    private let debounce: Duration
    private let confirmWindow: Duration
    private var pending: Task<Void, Never>?
    private var confirm: Task<Void, Never>?
    private var lastSent: (key: String, grid: Grid)?
    private var hostGrid: Grid?
    private(set) var sentGrids: [Grid] = []

    init(debounce: Duration = .milliseconds(320), confirmWindow: Duration = .milliseconds(1500)) {
        self.debounce = debounce
        self.confirmWindow = confirmWindow
    }

    nonisolated static func grid(for size: CGSize, metrics: TerminalFontMetrics) -> Grid? {
        guard size.width.isFinite, size.height.isFinite, size.width >= 1, size.height >= 1,
              metrics.advance > 0, metrics.lineHeight > 0 else { return nil }
        let cols = Int((size.width / metrics.advance).rounded(.down))
        let rows = Int((size.height / metrics.lineHeight).rounded(.down))
        return Grid(cols: min(columns.upperBound, max(columns.lowerBound, cols)),
                    rows: min(Self.rows.upperBound, max(Self.rows.lowerBound, rows)))
    }

    /// Call on every viewport, Dynamic Type, capability or connection change.
    /// `key` identifies session, epoch and connection generation.
    func update(viewport: CGSize, metrics: TerminalFontMetrics, key: String, enabled: Bool) {
        pending?.cancel()
        pending = nil
        guard enabled, let grid = Self.grid(for: viewport, metrics: metrics) else { return }
        if let lastSent, lastSent.key == key, lastSent.grid == grid { return }
        if hostGrid == grid {
            lastSent = (key, grid)
            sizeLocked = false
            return
        }
        pending = Task { [weak self, debounce] in
            try? await Task.sleep(for: debounce)
            guard !Task.isCancelled, let self else { return }
            self.sizeLocked = false
            if await self.send(grid) {
                self.lastSent = (key, grid)
                self.sentGrids.append(grid)
                self.armConfirmation(for: grid)
            }
        }
    }

    /// Call whenever an authoritative frame reports the host grid.
    func hostReported(cols: Int, rows: Int) {
        let reported = Grid(cols: cols, rows: rows)
        hostGrid = reported
        if let lastSent, lastSent.grid == reported {
            confirm?.cancel()
            confirm = nil
            sizeLocked = false
        }
    }

    func cancel() {
        pending?.cancel()
        confirm?.cancel()
        pending = nil
        confirm = nil
    }

    private func armConfirmation(for grid: Grid) {
        confirm?.cancel()
        confirm = Task { [weak self, confirmWindow] in
            try? await Task.sleep(for: confirmWindow)
            guard !Task.isCancelled, let self else { return }
            if self.hostGrid != grid { self.sizeLocked = true }
        }
    }
}
