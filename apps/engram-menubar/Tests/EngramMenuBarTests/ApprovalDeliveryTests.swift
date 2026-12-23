import Foundation
import XCTest
@testable import EngramMenuBar

final class ApprovalDeliveryTests: XCTestCase {
    func testOnlyCompleted2xxResponsesConfirmApprovalDelivery() {
        for status in [200, 204, 299] {
            XCTAssertNil(approvalDeliveryFailure(status: status, error: nil))
        }
        for status in [0, 199, 300, 401, 500] {
            XCTAssertNotNil(approvalDeliveryFailure(status: status, error: nil))
        }
        for status in [0, 200] {
            XCTAssertEqual(approvalDeliveryFailure(status: status, error: URLError(.timedOut)),
                           "Decision unconfirmed. Check the request before retrying.")
        }
    }
}
