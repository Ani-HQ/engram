import UIKit
import UserNotifications
import XCTest
@testable import Edith

final class CompanionTests: XCTestCase {
    @MainActor func testNotificationCategoriesAndActionProtection() async throws {
        // The hosted application registers its categories on launch. This
        // only reads them and never prompts for or changes permissions.
        let categories = await UNUserNotificationCenter.current().notificationCategories()
        let permission = try XCTUnwrap(categories.first { $0.identifier == "EDITH_PERMISSION" })
        let question = try XCTUnwrap(categories.first { $0.identifier == "EDITH_QUESTION" })
        XCTAssertEqual(permission.actions.map(\.title), ["Approve", "Deny"])
        XCTAssertEqual(question.actions.map(\.title), ["Quick Reply"])
        XCTAssertTrue(question.actions.first is UNTextInputNotificationAction)
        for action in permission.actions + question.actions {
            XCTAssertTrue(action.options.contains(.authenticationRequired))
        }
    }

    @MainActor func testAdaptivePaletteAndAssets() async throws {
        for name in ["engram-mark", "link", "mic", "terminal", "arrow-up", "settings-2"] {
            XCTAssertNotNil(UIImage(named: name))
        }
        let paper = try XCTUnwrap(UIColor(named: "ds-paper"))
        let light = UITraitCollection(userInterfaceStyle: .light)
        let dark = UITraitCollection(userInterfaceStyle: .dark)
        XCTAssertNotEqual(paper.resolvedColor(with: light), paper.resolvedColor(with: dark))
    }
}
