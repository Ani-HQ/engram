import SwiftUI
import UIKit

/// An sRGB8 color used by the terminal palette and contrast resolver.
struct TerminalRGB: Hashable, Sendable {
    let r: UInt8
    let g: UInt8
    let b: UInt8

    init(_ r: UInt8, _ g: UInt8, _ b: UInt8) {
        self.r = r
        self.g = g
        self.b = b
    }

    init(hex: Int) {
        self.init(UInt8((hex >> 16) & 0xff), UInt8((hex >> 8) & 0xff), UInt8(hex & 0xff))
    }

    var hex: Int { Int(r) << 16 | Int(g) << 8 | Int(b) }

    var color: Color {
        Color(.sRGB, red: Double(r) / 255, green: Double(g) / 255, blue: Double(b) / 255, opacity: 1)
    }
}

enum TerminalAppearance: Hashable, Sendable {
    case light, dark

    init(_ scheme: ColorScheme) { self = scheme == .dark ? .dark : .light }
}

/// Terminal colors for `TerminalView`. The 16 ANSI tokens are tuned per
/// appearance to reach WCAG AA (≥ 4.5:1) on `Theme.sunken`. Every final
/// foreground/background pair (256-color, truecolor, dim, inverse) is clamped
/// to 4.5:1 by blending toward black or white. Italic is never rendered.
enum TerminalPalette {
    static let minimumContrast = 4.5

    /// `Theme.sunken` (#eef1ef / #0c0e0d): the terminal canvas.
    static func background(_ appearance: TerminalAppearance) -> TerminalRGB {
        appearance == .dark ? TerminalRGB(hex: 0x0c0e0d) : TerminalRGB(hex: 0xeef1ef)
    }

    /// `Theme.ink` (#111615 / #ededed): default terminal text.
    static func ink(_ appearance: TerminalAppearance) -> TerminalRGB {
        appearance == .dark ? TerminalRGB(hex: 0xededed) : TerminalRGB(hex: 0x111615)
    }

    /// ANSI 0–15: black, red, green, yellow, blue, magenta, cyan, white, then brights.
    static let light: [TerminalRGB] = [
        0x111615, 0x99211d, 0x146143, 0x805000, 0x214e9c, 0x74378c, 0x00636a, 0x505c58,
        0x3b4642, 0xb92b27, 0x0f7a53, 0x8a5900, 0x295dbc, 0x923799, 0x006f77, 0x606b66
    ].map(TerminalRGB.init(hex:))

    static let dark: [TerminalRGB] = [
        0x808b86, 0xea8580, 0x62bf94, 0xd6ad5e, 0x729deb, 0xc791dd, 0x57b6be, 0xc6ceca,
        0xa1aaa6, 0xf0aaa5, 0x77d9ad, 0xedc686, 0x9dbafa, 0xe7b0fb, 0x85dce2, 0xededed
    ].map(TerminalRGB.init(hex:))

    static func ansi(_ index: UInt8, _ appearance: TerminalAppearance) -> TerminalRGB {
        let table = appearance == .dark ? dark : light
        return table[Int(index) % 16]
    }

    /// xterm 256-color: 0–15 adaptive, 16–231 6×6×6 cube, 232–255 grayscale.
    static func xterm(_ index: UInt8, _ appearance: TerminalAppearance) -> TerminalRGB {
        switch index {
        case 0...15:
            return ansi(index, appearance)
        case 16...231:
            let levels: [UInt8] = [0, 95, 135, 175, 215, 255]
            let value = Int(index) - 16
            return TerminalRGB(levels[value / 36], levels[(value / 6) % 6], levels[value % 6])
        default:
            let gray = UInt8(8 + 10 * (Int(index) - 232))
            return TerminalRGB(gray, gray, gray)
        }
    }

    /// The literal color for a wire color, or nil for the default.
    static func literal(_ color: TerminalColor, _ appearance: TerminalAppearance) -> TerminalRGB? {
        switch color {
        case .default: nil
        case .ansi(let index): ansi(index, appearance)
        case .indexed(let index): xterm(index, appearance)
        case .rgb(let r, let g, let b): TerminalRGB(r, g, b)
        }
    }

    struct Resolved: Hashable, Sendable {
        let foreground: TerminalRGB
        /// nil keeps the terminal canvas (`Theme.sunken`).
        let background: TerminalRGB?
        let bold: Bool
        let underline: Bool
        let strikethrough: Bool
    }

    static func resolve(_ run: TerminalRun?, _ appearance: TerminalAppearance) -> Resolved {
        guard let run else {
            return Resolved(foreground: ink(appearance), background: nil, bold: false, underline: false, strikethrough: false)
        }
        let key = CacheKey(fg: run.foreground, bg: run.background, attrs: run.attributes.rawValue, appearance: appearance)
        if let hit = cache.value(for: key) { return hit }

        let canvas = background(appearance)
        var fg = literal(run.foreground, appearance) ?? ink(appearance)
        var bg = literal(run.background, appearance)
        if run.attributes.contains(.inverse) {
            let swapped = bg ?? canvas
            bg = fg
            fg = swapped
        }
        let effective = bg ?? canvas
        if run.attributes.contains(.dim) {
            fg = blend(fg, toward: effective, amount: 0.25)
        }
        fg = ensureContrast(fg, on: effective)
        let resolved = Resolved(
            foreground: fg, background: bg,
            bold: run.attributes.contains(.bold),
            underline: run.attributes.contains(.underline),
            strikethrough: run.attributes.contains(.strikethrough)
        )
        cache.insert(resolved, for: key)
        return resolved
    }

    // MARK: Contrast

    static func relativeLuminance(_ color: TerminalRGB) -> Double {
        func channel(_ value: UInt8) -> Double {
            let c = Double(value) / 255
            return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b)
    }

    static func contrast(_ a: TerminalRGB, _ b: TerminalRGB) -> Double {
        let la = relativeLuminance(a), lb = relativeLuminance(b)
        return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)
    }

    static func blend(_ color: TerminalRGB, toward target: TerminalRGB, amount: Double) -> TerminalRGB {
        func mix(_ a: UInt8, _ b: UInt8) -> UInt8 {
            UInt8(max(0, min(255, (Double(a) + (Double(b) - Double(a)) * amount).rounded())))
        }
        return TerminalRGB(mix(color.r, target.r), mix(color.g, target.g), mix(color.b, target.b))
    }

    /// Returns `color` if it already reaches the minimum, otherwise the
    /// smallest blend toward black or white (whichever contrasts more) that does.
    static func ensureContrast(_ color: TerminalRGB, on background: TerminalRGB,
                               minimum: Double = minimumContrast) -> TerminalRGB {
        if contrast(color, background) >= minimum { return color }
        let black = TerminalRGB(0, 0, 0), white = TerminalRGB(255, 255, 255)
        let endpoint = contrast(black, background) >= contrast(white, background) ? black : white
        var low = 0.0, high = 1.0
        for _ in 0..<16 {
            let mid = (low + high) / 2
            if contrast(blend(color, toward: endpoint, amount: mid), background) >= minimum { high = mid } else { low = mid }
        }
        var amount = high
        var result = blend(color, toward: endpoint, amount: amount)
        while contrast(result, background) < minimum && amount < 1 {
            amount = min(1, amount + 1.0 / 255)
            result = blend(color, toward: endpoint, amount: amount)
        }
        return result
    }

    // MARK: Cache

    private struct CacheKey: Hashable {
        let fg: TerminalColor
        let bg: TerminalColor
        let attrs: UInt8
        let appearance: TerminalAppearance
    }

    private final class Cache: @unchecked Sendable {
        private let lock = NSLock()
        private var storage: [CacheKey: Resolved] = [:]

        func value(for key: CacheKey) -> Resolved? {
            lock.lock()
            defer { lock.unlock() }
            return storage[key]
        }

        func insert(_ value: Resolved, for key: CacheKey) {
            lock.lock()
            defer { lock.unlock() }
            if storage.count >= 4096 { storage.removeAll(keepingCapacity: true) }
            storage[key] = value
        }
    }

    private static let cache = Cache()
}
