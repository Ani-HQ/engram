import AppKit
import SwiftUI
import XCTest
@testable import EngramMenuBar

enum EdithSnapshotRenderer {
    static let fixedNow: Date = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: "2026-12-18T05:00:00Z") ?? Date(timeIntervalSince1970: 1_797_570_000)
    }()

    @MainActor
    static func renderPNG<Content: View>(
        view: Content,
        size: CGSize,
        colorScheme: ColorScheme,
        scale: CGFloat = 2
    ) throws -> Data {
        let appearance = try XCTUnwrap(
            NSAppearance(named: colorScheme == .dark ? .darkAqua : .aqua)
        )

        let context = EdithRenderContext(
            now: fixedNow,
            frozen: true,
            appearance: colorScheme,
            opaqueMaterials: true
        )

        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))

        let content = view
            .frame(width: size.width, height: size.height, alignment: .topLeading)
            .background(EdithBrand.canvas)
            .environment(\.colorScheme, colorScheme)
            .environment(\.displayScale, scale)
            .environment(\.locale, Locale(identifier: "en_US_POSIX"))
            .environment(\.calendar, calendar)
            .environment(\.timeZone, calendar.timeZone)
            .environment(\.edithRenderContext, context)
            .transaction { transaction in
                transaction.animation = nil
                transaction.disablesAnimations = true
            }

        var output: CGImage?

        appearance.performAsCurrentDrawingAppearance {
            let renderer = ImageRenderer(content: content)
            renderer.scale = scale
            renderer.proposedSize = ProposedViewSize(width: size.width, height: size.height)
            renderer.isOpaque = true
            output = renderer.cgImage
        }

        let image = try XCTUnwrap(output, "ImageRenderer returned no CGImage")

        let expectedWidth = Int((size.width * scale).rounded())
        let expectedHeight = Int((size.height * scale).rounded())
        XCTAssertEqual(image.width, expectedWidth)
        XCTAssertEqual(image.height, expectedHeight)

        let bitmap = NSBitmapImageRep(cgImage: image)
        let data = try XCTUnwrap(
            bitmap.representation(using: .png, properties: [:]),
            "PNG export failed"
        )

        XCTAssertFalse(data.isEmpty)
        XCTAssertEqual(Array(data.prefix(8)), [137, 80, 78, 71, 13, 10, 26, 10])

        let decoded = try XCTUnwrap(NSBitmapImageRep(data: data))
        XCTAssertEqual(decoded.pixelsWide, expectedWidth)
        XCTAssertEqual(decoded.pixelsHigh, expectedHeight)

        // Verify canvas color in unobstructed top-left margin and non-blank content across sampled points.
        if let corner = decoded.colorAt(x: 2, y: 2)?.usingColorSpace(.sRGB) {
            let expectedHex = colorScheme == .dark ? EdithBrand.canvasHex.dark : EdithBrand.canvasHex.light
            let er = CGFloat((expectedHex >> 16) & 255) / 255
            let eg = CGFloat((expectedHex >> 8) & 255) / 255
            let eb = CGFloat(expectedHex & 255) / 255
            XCTAssertEqual(corner.redComponent, er, accuracy: 0.04)
            XCTAssertEqual(corner.greenComponent, eg, accuracy: 0.04)
            XCTAssertEqual(corner.blueComponent, eb, accuracy: 0.04)
        }

        var distinctPixels = 0
        let stepX = max(1, expectedWidth / 12)
        let stepY = max(1, expectedHeight / 20)
        let base = decoded.colorAt(x: 2, y: 2)?.usingColorSpace(.sRGB)
        for y in stride(from: stepY, to: expectedHeight - 2, by: stepY) {
            for x in stride(from: stepX, to: expectedWidth - 2, by: stepX) {
                if let sample = decoded.colorAt(x: x, y: y)?.usingColorSpace(.sRGB), let base {
                    let delta = abs(sample.redComponent - base.redComponent)
                        + abs(sample.greenComponent - base.greenComponent)
                        + abs(sample.blueComponent - base.blueComponent)
                    if delta > 0.02 {
                        distinctPixels += 1
                    }
                }
            }
        }
        XCTAssertGreaterThan(distinctPixels, 3, "Snapshot appears blank or uniform")

        return data
    }

    static func exportIfRequested(_ png: Data, name: String) throws {
        guard let raw = ProcessInfo.processInfo.environment["ENGRAM_SNAPSHOT_DIR"],
              !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            return
        }

        let directory = URL(fileURLWithPath: raw, isDirectory: true).standardizedFileURL
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let destination = directory
            .appendingPathComponent(name)
            .appendingPathExtension("png")
        try png.write(to: destination, options: .atomic)
    }
}
