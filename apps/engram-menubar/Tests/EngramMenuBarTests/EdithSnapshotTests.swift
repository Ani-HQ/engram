import SwiftUI
import XCTest
@testable import EngramMenuBar

final class EdithSnapshotTests: XCTestCase {
    func testCoreLightAndDarkSnapshots() async throws {
        try await MainActor.run {
            for fixture in EdithSnapshotFixtures.core() {
                let lightPNG = try EdithSnapshotRenderer.renderPNG(
                    view: fixture.makeView(),
                    size: fixture.size,
                    colorScheme: .light,
                    scale: 2
                )
                let darkPNG = try EdithSnapshotRenderer.renderPNG(
                    view: fixture.makeView(),
                    size: fixture.size,
                    colorScheme: .dark,
                    scale: 2
                )

                XCTAssertGreaterThan(lightPNG.count, 1000, "\(fixture.name)-light")
                XCTAssertGreaterThan(darkPNG.count, 1000, "\(fixture.name)-dark")
                XCTAssertNotEqual(lightPNG, darkPNG, "\(fixture.name) light and dark renders must differ")

                try EdithSnapshotRenderer.exportIfRequested(lightPNG, name: "\(fixture.name)-light")
                try EdithSnapshotRenderer.exportIfRequested(darkPNG, name: "\(fixture.name)-dark")
            }
        }
    }

    func testExtraStateSnapshots() async throws {
        try await MainActor.run {
            for fixture in EdithSnapshotFixtures.extraStates() {
                for scheme in [ColorScheme.light, .dark] {
                    let suffix = scheme == .light ? "light" : "dark"
                    let png = try EdithSnapshotRenderer.renderPNG(
                        view: fixture.makeView(),
                        size: fixture.size,
                        colorScheme: scheme,
                        scale: 2
                    )
                    XCTAssertGreaterThan(png.count, 500, "\(fixture.name)-\(suffix)")
                    try EdithSnapshotRenderer.exportIfRequested(png, name: "\(fixture.name)-\(suffix)")
                }
            }
        }
    }
}
