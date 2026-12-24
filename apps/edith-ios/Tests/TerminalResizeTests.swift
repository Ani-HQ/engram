import SwiftUI
import UIKit
import XCTest
@testable import Edith

@MainActor
final class TerminalResizeTests: XCTestCase {
    private let metrics = TerminalFontMetrics(advance: 7.8, lineHeight: 15.5)

    func testGridIsClampedToMobileRange() {
        typealias Grid = TerminalResizeCoordinator.Grid
        XCTAssertEqual(TerminalResizeCoordinator.grid(for: CGSize(width: 10, height: 10), metrics: metrics), Grid(cols: 40, rows: 5))
        XCTAssertEqual(TerminalResizeCoordinator.grid(for: CGSize(width: 5000, height: 5000), metrics: metrics), Grid(cols: 160, rows: 100))
        XCTAssertEqual(TerminalResizeCoordinator.grid(for: CGSize(width: 351, height: 310), metrics: metrics), Grid(cols: 45, rows: 20))
        XCTAssertNil(TerminalResizeCoordinator.grid(for: .zero, metrics: metrics))
        XCTAssertNil(TerminalResizeCoordinator.grid(for: CGSize(width: CGFloat.nan, height: 100), metrics: metrics))
        XCTAssertNil(TerminalResizeCoordinator.grid(for: CGSize(width: CGFloat.infinity, height: 100), metrics: metrics))
        XCTAssertNil(TerminalResizeCoordinator.grid(for: CGSize(width: 100, height: 100),
                                                    metrics: TerminalFontMetrics(advance: 0, lineHeight: 10)))
        for size in [CGSize(width: 320, height: 200), CGSize(width: 1366, height: 1024), CGSize(width: 2, height: 9999)] {
            let grid = TerminalResizeCoordinator.grid(for: size, metrics: metrics)!
            XCTAssertTrue(TerminalResizeCoordinator.columns.contains(grid.cols))
            XCTAssertTrue(TerminalResizeCoordinator.rows.contains(grid.rows))
        }
    }

    func testFontMetricsFollowDynamicType() {
        let small = TerminalFontMetrics.resolve(.small)
        let large = TerminalFontMetrics.resolve(.accessibilityExtraLarge)
        XCTAssertGreaterThan(small.advance, 1)
        XCTAssertGreaterThan(large.advance, small.advance)
        XCTAssertGreaterThan(large.lineHeight, small.lineHeight)
        XCTAssertEqual(DynamicTypeSize.xxxLarge.uiCategory, .extraExtraExtraLarge)
    }

    func testDebouncedDedupedAndGated() async throws {
        let resize = TerminalResizeCoordinator(debounce: .milliseconds(20), confirmWindow: .milliseconds(40))
        var sent: [TerminalResizeCoordinator.Grid] = []
        resize.send = { sent.append($0); return true }

        resize.update(viewport: CGSize(width: 351, height: 310), metrics: metrics, key: "a:1:1", enabled: false)
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertTrue(sent.isEmpty, "disabled without PTY_WRITE")

        for width in stride(from: 300, through: 400, by: 20) {
            resize.update(viewport: CGSize(width: CGFloat(width), height: 310), metrics: metrics, key: "a:1:1", enabled: true)
        }
        try await Task.sleep(for: .milliseconds(80))
        XCTAssertEqual(sent, [.init(cols: 51, rows: 20)], "only the settled size is sent")

        resize.update(viewport: CGSize(width: 400, height: 310), metrics: metrics, key: "a:1:1", enabled: true)
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(sent.count, 1, "identical size is not resent")

        resize.hostReported(cols: 51, rows: 20)
        resize.update(viewport: CGSize(width: 400, height: 310), metrics: metrics, key: "a:1:2", enabled: true)
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(sent.count, 1, "a reconnect does not resend when the host already matches")
    }

    func testUnconfirmedResizeIsDistinctFromHostLockAndStopsRetrying() async throws {
        let resize = TerminalResizeCoordinator(debounce: .milliseconds(10), confirmWindow: .milliseconds(40))
        var sent = 0
        resize.send = { _ in sent += 1; return true }
        resize.hostReported(cols: 120, rows: 40)
        resize.update(viewport: CGSize(width: 351, height: 310), metrics: metrics, key: "a:1:1", enabled: true)
        try await Task.sleep(for: .milliseconds(30))
        resize.hostReported(cols: 120, rows: 40) // the Mac kept its size
        try await Task.sleep(for: .milliseconds(80))
        XCTAssertTrue(resize.resizeUnconfirmed, "unconfirmed resize should be flagged without falsely asserting host lock")
        XCTAssertFalse(resize.sizeLocked, "only an explicit host lock sets sizeLocked")
        resize.update(viewport: CGSize(width: 351, height: 310), metrics: metrics, key: "a:1:1", enabled: true)
        try await Task.sleep(for: .milliseconds(40))
        XCTAssertEqual(sent, 1, "no retry until the viewport changes")

        resize.update(viewport: CGSize(width: 500, height: 310), metrics: metrics, key: "a:1:1", enabled: true)
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(sent, 2)
        XCTAssertFalse(resize.resizeUnconfirmed)
        resize.hostReported(cols: 64, rows: 20)
        try await Task.sleep(for: .milliseconds(80))
        XCTAssertEqual(resize.resizeStatus, .idle, "confirmed by the host")
    }

    func testStaleConfirmationIsCancelledWhenViewportReturnsToHostGrid() async throws {
        let resize = TerminalResizeCoordinator(debounce: .milliseconds(10), confirmWindow: .milliseconds(80))
        var sent: [TerminalResizeCoordinator.Grid] = []
        resize.send = { sent.append($0); return true }
        resize.hostReported(cols: 64, rows: 20)

        // Send Grid A (45x20), arm confirmation timer.
        resize.update(viewport: CGSize(width: 351, height: 310), metrics: metrics, key: "a:1:1", enabled: true)
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(sent, [.init(cols: 45, rows: 20)])

        // Viewport returns to current host grid (64x20) before A's timer fires.
        resize.update(viewport: CGSize(width: 500, height: 310), metrics: metrics, key: "a:1:1", enabled: true)
        try await Task.sleep(for: .milliseconds(120))
        XCTAssertEqual(resize.resizeStatus, .idle, "stale confirmation for Grid A must not fire")
        XCTAssertFalse(resize.resizeUnconfirmed)
        XCTAssertFalse(resize.sizeLocked)
    }

    func testHeightOnlyMismatchMarksUnconfirmedAndFailedSendAllowsRetry() async throws {
        let resize = TerminalResizeCoordinator(debounce: .milliseconds(10), confirmWindow: .milliseconds(40))
        var shouldSucceed = false
        var attempts = 0
        resize.send = { _ in
            attempts += 1
            return shouldSucceed
        }

        // Failed send must not poison lastSent so retrying the same viewport works.
        resize.update(viewport: CGSize(width: 351, height: 310), metrics: metrics, key: "a:1:1", enabled: true)
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(attempts, 1)
        XCTAssertTrue(resize.sentGrids.isEmpty)
        XCTAssertEqual(resize.resizeStatus, .sendFailed)

        shouldSucceed = true
        resize.update(viewport: CGSize(width: 351, height: 310), metrics: metrics, key: "a:1:1", enabled: true)
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(attempts, 2)
        XCTAssertEqual(resize.sentGrids, [.init(cols: 45, rows: 20)])

        // Same cols (45) but different rows (40) means height did not confirm.
        resize.hostReported(cols: 45, rows: 40)
        try await Task.sleep(for: .milliseconds(80))
        XCTAssertTrue(resize.resizeUnconfirmed, "height-only mismatch must remain unconfirmed")

        resize.hostReported(cols: 45, rows: 20)
        XCTAssertEqual(resize.resizeStatus, .idle, "exact cols and rows clears state")
    }

    func testSameGridViewportUpdateDoesNotCancelActiveConfirmation() async throws {
        let resize = TerminalResizeCoordinator(debounce: .milliseconds(10), confirmWindow: .milliseconds(60))
        var sent = 0
        resize.send = { _ in sent += 1; return true }
        resize.hostReported(cols: 120, rows: 40)

        // 351x310 -> 45x20
        resize.update(viewport: CGSize(width: 351, height: 310), metrics: metrics, key: "a:1:1", enabled: true)
        try await Task.sleep(for: .milliseconds(25))
        XCTAssertEqual(sent, 1)
        XCTAssertEqual(resize.resizeStatus, .pending)

        // 354x312 also resolves to 45x20 — must NOT cancel the active confirmation timer.
        resize.update(viewport: CGSize(width: 354, height: 312), metrics: metrics, key: "a:1:1", enabled: true)
        try await Task.sleep(for: .milliseconds(70))
        XCTAssertEqual(sent, 1)
        XCTAssertEqual(resize.resizeStatus, .unconfirmed, "confirmation timer must survive same-grid updates")
    }
}
