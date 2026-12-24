import UIKit
import XCTest
@testable import Edith

final class TerminalPaletteTests: XCTestCase {
    private let appearances: [TerminalAppearance] = [.light, .dark]

    func testSixteenColorTokensMeetWCAGAAOnSunken() {
        for appearance in appearances {
            let canvas = TerminalPalette.background(appearance)
            let table = appearance == .dark ? TerminalPalette.dark : TerminalPalette.light
            XCTAssertEqual(table.count, 16)
            for (index, color) in table.enumerated() {
                let ratio = TerminalPalette.contrast(color, canvas)
                XCTAssertGreaterThanOrEqual(ratio, 4.5, "\(appearance) ANSI \(index) #\(String(color.hex, radix: 16)) = \(ratio)")
            }
            XCTAssertGreaterThanOrEqual(TerminalPalette.contrast(TerminalPalette.ink(appearance), canvas), 4.5)
        }
    }

    func testPaletteCanvasMatchesThemeSunkenAsset() throws {
        let sunken = try XCTUnwrap(UIColor(named: "ds-surface-sunken"))
        for (appearance, style) in [(TerminalAppearance.light, UIUserInterfaceStyle.light), (.dark, .dark)] {
            let resolved = sunken.resolvedColor(with: UITraitCollection(userInterfaceStyle: style))
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            XCTAssertTrue(resolved.getRed(&r, green: &g, blue: &b, alpha: &a))
            let rgb = TerminalRGB(UInt8((r * 255).rounded()), UInt8((g * 255).rounded()), UInt8((b * 255).rounded()))
            XCTAssertEqual(rgb, TerminalPalette.background(appearance), "\(appearance)")
        }
    }

    func testEveryResolvedPairIsClampedToAA() {
        let attributeSets: [TerminalAttributes] = [[], .dim, .inverse, [.dim, .inverse], [.bold, .underline]]
        var colors: [TerminalColor] = [.default]
        colors += (0..<16).map { .ansi(UInt8($0)) }
        colors += (16...255).map { .indexed(UInt8($0)) }
        var generator = SystemRandomNumberGenerator()
        colors += (0..<64).map { _ in .rgb(.random(in: 0...255, using: &generator), .random(in: 0...255, using: &generator),
                                           .random(in: 0...255, using: &generator)) }
        let backgrounds: [TerminalColor] = [.default, .ansi(0), .ansi(3), .ansi(7), .indexed(244), .rgb(128, 128, 128), .rgb(255, 255, 0)]
        for appearance in appearances {
            for foreground in colors {
                for background in backgrounds {
                    for attributes in attributeSets {
                        let run = TerminalRun(start: 0, length: 1, foreground: foreground, background: background, attributes: attributes)
                        let resolved = TerminalPalette.resolve(run, appearance)
                        let canvas = resolved.background ?? TerminalPalette.background(appearance)
                        let ratio = TerminalPalette.contrast(resolved.foreground, canvas)
                        XCTAssertGreaterThanOrEqual(ratio, 4.5, "\(appearance) \(foreground) on \(background) \(attributes)")
                    }
                }
            }
        }
    }

    func testContrastCorrectionIsMinimalAndKeepsPassingColors() {
        let light = TerminalPalette.background(.light)
        let yellow = TerminalRGB(hex: 0xffff00)
        let corrected = TerminalPalette.ensureContrast(yellow, on: light)
        XCTAssertNotEqual(corrected, yellow)
        XCTAssertGreaterThanOrEqual(TerminalPalette.contrast(corrected, light), 4.5)
        XCTAssertLessThan(TerminalPalette.contrast(corrected, light), 5.5, "correction should be minimal")
        let navy = TerminalRGB(hex: 0x000080)
        let dark = TerminalPalette.background(.dark)
        XCTAssertGreaterThanOrEqual(TerminalPalette.contrast(TerminalPalette.ensureContrast(navy, on: dark), dark), 4.5)
        let ink = TerminalPalette.ink(.light)
        XCTAssertEqual(TerminalPalette.ensureContrast(ink, on: light), ink)
    }

    func testDefaultsInverseAndXtermMapping() {
        XCTAssertEqual(TerminalPalette.resolve(nil, .dark).foreground, TerminalPalette.ink(.dark))
        XCTAssertNil(TerminalPalette.resolve(nil, .dark).background)
        let inverse = TerminalRun(start: 0, length: 1, foreground: .default, background: .default, attributes: .inverse)
        let resolved = TerminalPalette.resolve(inverse, .light)
        XCTAssertEqual(resolved.background, TerminalPalette.ink(.light))
        XCTAssertEqual(TerminalPalette.xterm(16, .light), TerminalRGB(0, 0, 0))
        XCTAssertEqual(TerminalPalette.xterm(231, .light), TerminalRGB(255, 255, 255))
        XCTAssertEqual(TerminalPalette.xterm(196, .light), TerminalRGB(255, 0, 0))
        XCTAssertEqual(TerminalPalette.xterm(232, .light), TerminalRGB(8, 8, 8))
        XCTAssertEqual(TerminalPalette.xterm(255, .light), TerminalRGB(238, 238, 238))
        XCTAssertEqual(TerminalPalette.xterm(9, .dark), TerminalPalette.dark[9])
        let bold = TerminalRun(start: 0, length: 1, foreground: .ansi(2), background: .default, attributes: [.bold, .strikethrough])
        XCTAssertTrue(TerminalPalette.resolve(bold, .light).bold)
        XCTAssertTrue(TerminalPalette.resolve(bold, .light).strikethrough)
        XCTAssertFalse(TerminalPalette.resolve(bold, .light).underline)
    }
}
