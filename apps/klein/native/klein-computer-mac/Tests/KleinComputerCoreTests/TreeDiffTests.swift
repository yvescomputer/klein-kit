import XCTest
@testable import KleinComputerCore

final class ElementIdsTests: XCTestCase {
    func testAnElementKeepsItsIdAndNewOnesGetTheNext() {
        var ids = ElementIds<String>()
        XCTAssertEqual(ids.assign(["window", "toolbar", "send"]), [0, 1, 2])
        // A new field appears between them; the others keep their ids.
        XCTAssertEqual(ids.assign(["window", "toolbar", "to", "send"]), [0, 1, 3, 2])
        XCTAssertEqual(ids.id(of: "send"), 2)
        XCTAssertEqual(ids.next, 4)
    }

    func testAGoneElementsIdIsNeverHandedOutAgain() {
        var ids = ElementIds<String>()
        _ = ids.assign(["window", "dialog", "ok"])
        XCTAssertEqual(ids.assign(["window"]), [0])
        XCTAssertNil(ids.id(of: "ok"))
        // The same dialog opening again is a new element to the agent.
        XCTAssertEqual(ids.assign(["window", "dialog", "ok"]), [0, 3, 4])
    }

    func testAWalkCutShortKeepsTheIdsItDidNotReach() {
        var ids = ElementIds<String>()
        _ = ids.assign(["window", "a", "b", "c"])
        XCTAssertEqual(ids.assign(["window", "a"], forgetOthers: false), [0, 1])
        XCTAssertEqual(ids.assign(["window", "a", "b", "c"]), [0, 1, 2, 3])
        XCTAssertEqual(ids.id(for: "d"), 4)
        XCTAssertEqual(ids.id(for: "d"), 4)
    }

    func testRepeatsShareAnId() {
        var ids = ElementIds<String>()
        XCTAssertEqual(ids.assign(["a", "b", "a"]), [0, 1, 0])
    }
}

final class TreeDiffTests: XCTestCase {
    func line(_ id: Int, _ text: String, depth: Int = 1) -> TreeLine {
        TreeLine(key: "e\(id)", text: String(repeating: "  ", count: depth) + "e\(id) \(text)")
    }

    var tree: [TreeLine] {
        [
            TreeLine(key: "e0", text: "e0 window \"Mail\" @0,0,800,600"),
            line(1, "toolbar"),
            line(2, "button \"Send\" @700,10,60,24 actions=press", depth: 2),
            line(3, "text field \"To\" = \"anna@example.com\" @80,50,500,22"),
            line(4, "text field \"Subject\" @80,80,500,22"),
            line(5, "text area \"Body\" @80,110,500,400"),
            line(6, "button \"Cancel\" @600,10,60,24 actions=press", depth: 2),
        ]
    }

    func testListsRemovedThenAddedAndChangedLinesFlat() {
        var next = tree
        next[3] = line(3, "text field \"To\" = \"bob@example.com\" [focused] @80,50,500,22")
        next.remove(at: 6)
        next.insert(line(9, "text \"Draft saved\" @80,520,120,16"), at: 5)
        XCTAssertEqual(
            TreeDiff.text(from: tree, to: next, since: 7),
            """
            (diff from rev 7: 1 added, 1 removed, 1 changed; pass diff: false for the whole tree)
            - e6
            ~ e3 text field "To" = "bob@example.com" [focused] @80,50,500,22
            + e9 text "Draft saved" @80,520,120,16
            """
        )
    }

    func testSaysSoWhenNothingChanged() {
        XCTAssertEqual(TreeDiff.text(from: tree, to: tree, since: 12), "(no changes since rev 12)")
        // Moving under another parent at the same place reads the same.
        var moved = tree
        moved[2] = line(2, "button \"Send\" @700,10,60,24 actions=press", depth: 1)
        XCTAssertEqual(TreeDiff.text(from: tree, to: moved, since: 12), "(no changes since rev 12)")
    }

    func testSendsTheWholeTreeWhenMostOfItChanged() {
        XCTAssertNil(TreeDiff.text(from: [], to: tree, since: 1), "no earlier tree")
        // A new page: everything but the window and toolbar is new. 2 kept of 2 + 5 + 5 lines.
        let page = Array(tree.prefix(2)) + (20..<25).map { line($0, "link \"Result \($0)\"") }
        XCTAssertNil(TreeDiff.text(from: tree, to: page, since: 3))
        // Four of seven lines changed (57%): still a diff.
        var some = tree
        for index in 3..<7 { some[index].text += " [selected]" }
        XCTAssertTrue(TreeDiff.text(from: tree, to: some, since: 3)?.hasPrefix("(diff from rev 3: 0 added, 0 removed, 4 changed;") == true)
        // Five of seven (71%): the whole tree.
        some[2].text += " [disabled]"
        XCTAssertNil(TreeDiff.text(from: tree, to: some, since: 3))
    }

    func testAMenuOpeningAddsItsHeaderAndItems() {
        let window = TreeSection(nodes: [Node(role: "AXWindow", title: "Notes", depth: 0)], ids: [0])
        let menu = TreeSection(kind: "menu", nodes: [Node(role: "AXMenu", depth: 0), Node(role: "AXMenuItem", title: "Copy Link", depth: 1)], ids: [15, 16])
        XCTAssertNil(
            TreeDiff.text(from: Tree.lines([window], geometry: nil), to: Tree.lines([window, menu], geometry: nil), since: 4),
            "3 of 4 lines are new: past 60%, so the whole tree"
        )
        let bigger = TreeSection(nodes: [Node(role: "AXWindow", title: "Notes", depth: 0)] + (1...9).map { Node(role: "AXButton", title: "B\($0)", depth: 1) }, ids: Array(0...9))
        XCTAssertEqual(
            TreeDiff.text(from: Tree.lines([bigger], geometry: nil), to: Tree.lines([bigger, menu], geometry: nil), since: 4),
            """
            (diff from rev 4: 3 added, 0 removed, 0 changed; pass diff: false for the whole tree)
            + menu (open)
            + e15 menu
            + e16 menu item "Copy Link"
            """
        )
        XCTAssertEqual(
            TreeDiff.text(from: Tree.lines([bigger, menu], geometry: nil), to: Tree.lines([bigger], geometry: nil), since: 5),
            """
            (diff from rev 5: 0 added, 3 removed, 0 changed; pass diff: false for the whole tree)
            - menu (open)
            - e15
            - e16
            """
        )
    }
}

final class LoadingTests: XCTestCase {
    let window = Rect(x: 0, y: 0, width: 800, height: 600)

    func testAWebAreaLoadsUntilItSaysItIsLoaded() {
        let page = Node(role: "AXWebArea", frame: Rect(x: 0, y: 0, width: 800, height: 600))
        XCTAssertTrue(Loading.shows(page, loaded: false, visible: window, maxValue: { nil }))
        XCTAssertFalse(Loading.shows(page, loaded: true, visible: window, maxValue: { nil }))
        XCTAssertFalse(Loading.shows(page, loaded: nil, visible: window, maxValue: { nil }))
    }

    func testOnlyVisibleSpinnersAndUnfinishedProgressCount() {
        let spinner = Node(role: "AXBusyIndicator", frame: Rect(x: 10, y: 10, width: 16, height: 16))
        XCTAssertTrue(Loading.shows(spinner, loaded: nil, visible: window, maxValue: { nil }))
        var away = spinner
        away.frame = Rect(x: 900, y: 10, width: 16, height: 16)
        XCTAssertFalse(Loading.shows(away, loaded: nil, visible: window, maxValue: { nil }))
        var spinning = Node(role: "AXProgressIndicator", frame: Rect(x: 10, y: 10, width: 100, height: 6))
        XCTAssertTrue(Loading.shows(spinning, loaded: nil, visible: window, maxValue: { nil }), "indeterminate")
        spinning.value = "40"
        XCTAssertTrue(Loading.shows(spinning, loaded: nil, visible: window, maxValue: { 100 }))
        spinning.value = "100"
        XCTAssertFalse(Loading.shows(spinning, loaded: nil, visible: window, maxValue: { 100 }))
        XCTAssertFalse(Loading.shows(Node(role: "AXButton", frame: window), loaded: false, visible: window, maxValue: { nil }))
    }
}
