import XCTest
@testable import KleinComputerCore

final class TreeTests: XCTestCase {
    let shot = ShotGeometry(frame: Rect(x: 1000, y: 100, width: 800, height: 600))

    func testRendersOneIndentedLinePerElement() {
        let nodes = [
            Node(role: "AXWindow", title: "Untitled", frame: Rect(x: 1000, y: 100, width: 800, height: 600), depth: 0),
            Node(role: "AXToolbar", depth: 1),
            Node(role: "AXButton", title: "Send", enabled: false, frame: Rect(x: 1700, y: 110, width: 60, height: 24), actions: ["AXPress", "AXShowMenu"], depth: 2),
            Node(role: "AXTextField", label: "To", value: "anna@example.com", focused: true, frame: Rect(x: 1080, y: 150, width: 500, height: 22), valueSettable: true, depth: 1),
        ]
        XCTAssertEqual(
            Tree.render(nodes, geometry: shot),
            """
            e0 window "Untitled" @0,0,800,600
              e1 toolbar
                e2 button "Send" [disabled] @700,10,60,24 actions=press,show menu
              e3 text field "To" = "anna@example.com" [focused,editable] @80,50,500,22
            """
        )
    }

    func testNeverShowsAPasswordFieldsValue() {
        let node = Node(role: "AXTextField", subrole: "AXSecureTextField", label: "Password", value: "hunter2", depth: 0)
        let text = Tree.render([node], geometry: shot)
        XCTAssertFalse(text.contains("hunter2"))
        XCTAssertTrue(text.contains("password field \"Password\" = (hidden)"))
        XCTAssertEqual(Tree.render([node], geometry: shot, query: "hunter"), "")
    }

    func testMarksElementsOutsideTheWindowAndClipsLongText() {
        let node = Node(role: "AXStaticText", value: String(repeating: "x", count: 500) + "\nmore", frame: Rect(x: 0, y: 0, width: 10, height: 10))
        let line = Tree.render([node], geometry: shot)
        XCTAssertTrue(line.hasSuffix("(offscreen)"))
        XCTAssertTrue(line.contains("…"))
        XCTAssertFalse(line.contains("\n"))
    }

    func testFiltersByQueryWithoutIndentation() {
        let nodes = [
            Node(role: "AXWindow", title: "Mail", depth: 0),
            Node(role: "AXButton", title: "Send", depth: 3),
            Node(role: "AXButton", title: "Cancel", depth: 3),
        ]
        XCTAssertEqual(Tree.render(nodes, geometry: nil, query: "send"), "e1 button \"Send\"")
        XCTAssertEqual(Tree.render(nodes, geometry: nil, query: "BUTTON").split(separator: "\n").count, 2)
    }

    func testNamesActions() {
        XCTAssertEqual(Tree.actionName("AXPress"), "press")
        XCTAssertEqual(Tree.actionName("Name:Archive\nTarget:0x0\nSelector:(null)"), "Archive")
        XCTAssertEqual(Tree.axAction(for: "press", available: ["AXPress"]), "AXPress")
        XCTAssertEqual(Tree.axAction(for: "AXIncrement", available: ["AXIncrement"]), "AXIncrement")
        XCTAssertEqual(Tree.axAction(for: "show menu", available: ["AXShowMenu"]), "AXShowMenu")
        XCTAssertEqual(Tree.axAction(for: "archive", available: ["Name:Archive\nTarget:0x0\nSelector:(null)"]), "Name:Archive\nTarget:0x0\nSelector:(null)")
        XCTAssertNil(Tree.axAction(for: "press", available: ["AXConfirm"]))
    }

    func testListsEveryActionButScrollingIntoView() {
        // Menus, raise and the clipboard are allowed now; scroll is how the agent scrolls.
        let popUp = Node(role: "AXPopUpButton", title: "Size", actions: ["AXPress", "AXShowMenu"], depth: 0)
        XCTAssertEqual(Tree.render([popUp], geometry: nil), "e0 pop-up button \"Size\" actions=press,show menu")
        let link = Node(role: "AXLink", title: "Docs", actions: ["AXPress", "Name:Copy Link\nTarget:0x0\nSelector:(null)", "AXScrollToVisible"], depth: 0)
        XCTAssertEqual(Tree.render([link], geometry: nil), "e0 link \"Docs\" actions=press,Copy Link")
        let window = Node(role: "AXWindow", title: "Mail", actions: ["AXRaise"], depth: 0)
        XCTAssertEqual(Tree.render([window], geometry: nil), "e0 window \"Mail\" actions=raise")
    }

    func testNumbersElementsByTheirStableIds() {
        let nodes = [
            Node(role: "AXWindow", title: "Mail", depth: 0),
            Node(role: "AXButton", title: "Send", depth: 1),
            Node(role: "AXButton", title: "Cancel", depth: 1),
        ]
        XCTAssertEqual(
            Tree.render(nodes, ids: [0, 7, 3], geometry: nil),
            """
            e0 window "Mail"
              e7 button "Send"
              e3 button "Cancel"
            """
        )
        XCTAssertEqual(Tree.render(nodes, ids: [0, 7, 3], geometry: nil, query: "send"), "e7 button \"Send\"")
    }

    func testOpenMenusFollowTheWindowUnderAHeaderWithFramesPastItsEdges() {
        let window = TreeSection(nodes: [Node(role: "AXWindow", title: "Notes", frame: Rect(x: 1000, y: 100, width: 800, height: 600), depth: 0)], ids: [0])
        // A context menu hanging off the window's right edge.
        let menuFrame = Rect(x: 1700, y: 300, width: 200, height: 60)
        let menu = TreeSection(kind: "menu", frame: menuFrame, nodes: [
            Node(role: "AXMenu", frame: menuFrame, depth: 0),
            Node(role: "AXMenuItem", title: "Copy", frame: Rect(x: 1700, y: 304, width: 200, height: 22), actions: ["AXPress", "AXCancel"], depth: 1),
        ], ids: [12, 13])
        let sheet = TreeSection(kind: "window", frame: Rect(x: 0, y: 0, width: 100, height: 50), nodes: [Node(role: "AXButton", title: "OK", depth: 0)], ids: [14])
        let otherMenu = TreeSection(kind: "menu", frame: nil, nodes: [Node(role: "AXMenu", depth: 0)], ids: [15])
        let lines = Tree.lines([window, menu, sheet, otherMenu], geometry: shot)
        XCTAssertEqual(lines.map(\.key), ["e0", "menu (open)", "e12", "e13", "window (open)", "e14", "menu (open) 2", "e15"])
        XCTAssertEqual(
            Tree.render([window, menu, sheet, otherMenu], geometry: shot),
            """
            e0 window "Notes" @0,0,800,600
            menu (open) @700,200,200,60
              e12 menu @700,200,200,60
                e13 menu item "Copy" @700,204,200,22 actions=press,cancel
            window (open) @-1000,-100,100,50
              e14 button "OK"
            menu (open) 2
              e15 menu
            """
        )
        // A query looks through the open menus too, without headers.
        XCTAssertEqual(Tree.render([window, menu], geometry: shot, query: "copy"), "e13 menu item \"Copy\" @700,204,200,22 actions=press,cancel")
    }

    func testMenuItemsInsideTheWindowsTreeKeepTheirFramesPastItsEdges() {
        // A pop-up button's open menu is its child in AX, so it is in the window's own tree.
        let item = Node(role: "AXMenuItem", title: "Large", frame: Rect(x: 1790, y: 650, width: 120, height: 22), depth: 0)
        XCTAssertEqual(Tree.render([item], geometry: shot), "e0 menu item \"Large\" @790,550,120,22")
        let button = Node(role: "AXButton", title: "Away", frame: Rect(x: 1900, y: 650, width: 20, height: 20), depth: 0)
        XCTAssertEqual(Tree.render([button], geometry: shot), "e0 button \"Away\" (offscreen)")
    }
}
