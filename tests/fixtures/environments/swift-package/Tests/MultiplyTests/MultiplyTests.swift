import XCTest
@testable import Multiply

final class MultiplyTests: XCTestCase {
    func testMultiply() { XCTAssertEqual(multiply(6, 7), 42) }
}
