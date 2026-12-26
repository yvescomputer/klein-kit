import XCTest
@testable import KleinComputerCore

final class CursorMathTests: XCTestCase {
    func testFlipsCGFramesIntoCocoaScreenSpace() {
        // A 1728x1117 main display: a window 33 points below its top edge, 1084 tall, ends at its bottom.
        XCTAssertEqual(
            CursorMath.cocoaFrame(Rect(x: 0, y: 33, width: 1728, height: 1084), primaryHeight: 1117),
            Rect(x: 0, y: 0, width: 1728, height: 1084)
        )
        XCTAssertEqual(
            CursorMath.cocoaFrame(Rect(x: 843, y: 64, width: 754, height: 600), primaryHeight: 1117),
            Rect(x: 843, y: 453, width: 754, height: 600)
        )
        // A display above the main one has negative CG y and Cocoa y beyond the main display's height.
        XCTAssertEqual(
            CursorMath.cocoaFrame(Rect(x: 100, y: -900, width: 800, height: 600), primaryHeight: 1117),
            Rect(x: 100, y: 1417, width: 800, height: 600)
        )
    }

    func testPutsGlobalPointsIntoTheOverlaysYUpSpace() {
        let frame = Rect(x: 843, y: 64, width: 754, height: 600)
        XCTAssertTrue(CursorMath.local(x: 843, y: 64, in: frame) == (0, 600))
        XCTAssertTrue(CursorMath.local(x: 843 + 754, y: 664, in: frame) == (754, 0))
        XCTAssertTrue(CursorMath.local(x: 900, y: 100, in: frame) == (57, 564))
    }

    func testTheArrowsTipIsItsAnchor() {
        XCTAssertEqual(CursorMath.arrowSize.width, 22.4, accuracy: 1e-9)
        XCTAssertEqual(CursorMath.arrowSize.height, 28, accuracy: 1e-9)
        let tip = CursorMath.arrowPoints()[0]
        let anchor = CursorMath.tipAnchor
        XCTAssertEqual(anchor.x * CursorMath.arrowSize.width, tip.x, accuracy: 1e-9)
        XCTAssertEqual(anchor.y * CursorMath.arrowSize.height, tip.y, accuracy: 1e-9)
        // y-up: the tip is at the top, the tail at the bottom.
        XCTAssertTrue(CursorMath.arrowPoints().allSatisfy { $0.y <= tip.y && $0.y >= 0 })
    }

    func testGlidesTakeAboutThreeHundredMillisecondsAndNeverMoreThan450() {
        XCTAssertEqual(CursorMath.glideDuration(distance: 0), 0)
        XCTAssertEqual(CursorMath.glideDuration(distance: 0.5), 0)
        XCTAssertEqual(CursorMath.glideDuration(distance: 400), 0.3, accuracy: 1e-9)
        XCTAssertLessThan(CursorMath.glideDuration(distance: 20), 0.15)
        XCTAssertEqual(CursorMath.glideDuration(distance: 5000), 0.45)
        XCTAssertEqual(CursorMath.glideDuration(distance: .infinity), 0)
        XCTAssertEqual(CursorMath.glideDuration(distance: .nan), 0)
        var previous = 0.0
        for distance in stride(from: 1.0, through: 3000, by: 50) {
            let duration = CursorMath.glideDuration(distance: distance)
            XCTAssertGreaterThanOrEqual(duration, previous)
            XCTAssertLessThanOrEqual(duration, CursorMath.maxGlide)
            previous = duration
        }
    }

    func testDragsKeepASteadySpeed() {
        XCTAssertEqual(CursorMath.keyTimes(along: []), [])
        XCTAssertEqual(CursorMath.keyTimes(along: [(5, 5)]), [0])
        XCTAssertEqual(CursorMath.keyTimes(along: [(0, 0), (30, 40), (30, 140)]), [0, 1.0 / 3, 1])
        XCTAssertEqual(CursorMath.keyTimes(along: [(7, 7), (7, 7), (7, 7)]), [0, 0.5, 1])
    }
}
