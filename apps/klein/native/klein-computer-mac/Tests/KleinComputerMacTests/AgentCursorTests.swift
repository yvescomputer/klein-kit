import CoreGraphics
import XCTest
@testable import KleinComputerCore
@testable import KleinComputerMac

final class AgentCursorTests: XCTestCase {
    /// Tests never open the cursor's window: every call is a no-op that returns at once.
    func testStaysOffUnderTests() {
        let cursor = AgentCursor(environment: [:])
        let started = Date()
        cursor.move(to: CGPoint(x: 100, y: 100), windowId: 1, frame: Rect(x: 0, y: 0, width: 500, height: 500))
        cursor.drag(along: [CGPoint(x: 1, y: 1), CGPoint(x: 400, y: 400)], windowId: 1, frame: Rect(x: 0, y: 0, width: 500, height: 500), duration: 1)
        cursor.click()
        cursor.hide()
        XCTAssertFalse(cursor.enabled)
        XCTAssertLessThan(Date().timeIntervalSince(started), 0.2)
        XCTAssertFalse(AgentCursor.shared.enabled)
    }

    func testTheEnvironmentTurnsItOff() {
        let cursor = AgentCursor(environment: ["KLEIN_COMPUTER_NO_CURSOR": "1"])
        cursor.enabled = true
        cursor.move(to: CGPoint(x: 100, y: 100), windowId: 1, frame: Rect(x: 0, y: 0, width: 500, height: 500))
        XCTAssertFalse(cursor.enabled)
    }
}
