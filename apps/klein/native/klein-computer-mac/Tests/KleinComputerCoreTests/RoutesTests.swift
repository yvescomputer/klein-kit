import XCTest
@testable import KleinComputerCore

final class RoutesTests: XCTestCase {
    let background = WindowFacts()
    let frontmost = WindowFacts(appIsFrontmost: true)
    let button = ElementFacts(role: "AXButton", actions: ["AXPress"])
    let field = ElementFacts(role: "AXTextField", focusSettable: true, valueSettable: true, selectedTextSettable: true)
    let popUp = ElementFacts(role: "AXPopUpButton", actions: ["AXPress", "AXShowMenu"])
    let us = KeyLayout.usANSI

    func key(_ combo: String) throws -> KeyCombo { try Keys.parse(combo, layout: us) }

    func testEventsAreRefusedOnlyWhereTheyCannotReachTheWindow() {
        XCTAssertNil(Routes.eventRefusal(background))
        // The app the user has in front is usable: the shell waits for the user to pause instead.
        XCTAssertNil(Routes.eventRefusal(frontmost))
        XCTAssertEqual(Routes.click(element: nil, byId: false, button: .left, count: 1, facts: frontmost), .events)
        XCTAssertEqual(Routes.scroll(element: nil, facts: frontmost, hasScrollBar: false), .events)
        for facts in [
            WindowFacts(minimized: true),
            WindowFacts(appHidden: true),
            WindowFacts(onScreen: false),
            WindowFacts(axWindowFound: false),
            WindowFacts(eventsDisabled: true),
        ] {
            XCTAssertNotNil(Routes.eventRefusal(facts), "\(facts)")
            XCTAssertEqual(Routes.click(element: nil, byId: false, button: .left, count: 1, facts: facts).code, .backgroundUnsupported)
            XCTAssertEqual(Routes.scroll(element: nil, facts: facts, hasScrollBar: false).code, .backgroundUnsupported)
            XCTAssertEqual(Routes.drag(from: nil, to: nil, facts: facts).code, .backgroundUnsupported)
        }
    }

    func testClicksPreferAccessibility() {
        XCTAssertEqual(Routes.click(element: button, byId: true, button: .left, count: 1, facts: background), .axAction("AXPress"))
        XCTAssertEqual(Routes.click(element: button, byId: true, button: .left, count: 1, facts: WindowFacts(minimized: true, appIsFrontmost: true)), .axAction("AXPress"))
        XCTAssertEqual(Routes.click(element: field, byId: true, button: .left, count: 1, facts: background), .axFocus)
        XCTAssertEqual(Routes.click(element: ElementFacts(role: "AXRow", selectedSettable: true), byId: true, button: .left, count: 1, facts: background), .axSelect)
        XCTAssertEqual(Routes.click(element: ElementFacts(role: "AXCell", actions: ["AXOpen"]), byId: true, button: .left, count: 2, facts: background), .axAction("AXOpen"))
        XCTAssertEqual(Routes.click(element: ElementFacts(role: "AXGroup"), byId: true, button: .left, count: 1, facts: background), .events)
        XCTAssertEqual(Routes.click(element: nil, byId: false, button: .middle, count: 1, facts: background), .events)
    }

    func testModifierAndHeldClicksArePostedEvents() {
        XCTAssertEqual(Routes.click(element: button, byId: true, button: .left, count: 1, facts: background, posted: true), .events)
        XCTAssertEqual(Routes.click(element: field, byId: true, button: .left, count: 1, facts: background, posted: true), .events)
        // Still never blind: a stale id or a disabled element is refused first.
        var gone = button
        gone.inTargetWindow = false
        XCTAssertEqual(Routes.click(element: gone, byId: true, button: .left, count: 1, facts: background, posted: true).code, .staleElement)
        var disabled = button
        disabled.enabled = false
        XCTAssertEqual(Routes.click(element: disabled, byId: true, button: .left, count: 1, facts: background, posted: true).code, .failed)
    }

    func testFocusesFieldsOfTheAppTheUserIsIn() {
        XCTAssertEqual(Routes.click(element: field, byId: true, button: .left, count: 1, facts: frontmost), .axFocus)
    }

    func testOpensMenusAndRightClicks() throws {
        for role in ["AXPopUpButton", "AXMenuButton", "AXMenuBarItem"] {
            XCTAssertEqual(Routes.click(element: ElementFacts(role: role, actions: ["AXPress"]), byId: true, button: .left, count: 1, facts: background), .axAction("AXPress"), role)
        }
        // Right clicks go as posted events, at an element or a point, so the app opens its context menu.
        XCTAssertEqual(Routes.click(element: button, byId: true, button: .right, count: 1, facts: background), .events)
        XCTAssertEqual(Routes.click(element: nil, byId: false, button: .right, count: 1, facts: frontmost), .events)
        XCTAssertEqual(Routes.click(element: nil, byId: false, button: .right, count: 1, facts: WindowFacts(minimized: true)).code, .backgroundUnsupported)
        var elsewhere = button
        elsewhere.inTargetWindow = false
        XCTAssertEqual(Routes.click(element: elsewhere, byId: false, button: .right, count: 1, facts: background).code, .backgroundUnsupported)
        // perform_action: Show Menu, Raise and a pop-up's Press are all fine.
        for action in ["AXShowMenu", "AXRaise", "AXPress"] {
            XCTAssertNil(Routes.actionRefusal(action, role: "AXPopUpButton"), action)
        }
        XCTAssertEqual(Routes.performAction("AXShowMenu", element: popUp, facts: background), .axAction("AXShowMenu"))
        XCTAssertEqual(Routes.performAction("AXRaise", element: ElementFacts(role: "AXWindow", actions: ["AXRaise"]), facts: frontmost), .axAction("AXRaise"))
        // Keys that press it.
        for name in ["Return", "space"] {
            XCTAssertEqual(Routes.key(try key(name), element: popUp, focused: popUp, facts: background, focusedWindowIsTarget: true), .axAction("AXPress"), name)
        }
        var focusedPopUp = popUp
        focusedPopUp.isFocused = true
        XCTAssertEqual(Routes.key(try key("Down"), element: focusedPopUp, focused: focusedPopUp, facts: background, focusedWindowIsTarget: true), .events)
        // A pop-up's choice is picked from its open menu, not set.
        XCTAssertEqual(Routes.setValue(element: popUp, facts: background).code, .backgroundUnsupported)
        XCTAssertTrue(Routes.setValue(element: popUp, facts: background).message.contains("show menu"))
    }

    func testAStaleElementIsNeverClickedBlind() {
        var other = button
        other.inTargetWindow = false
        XCTAssertEqual(Routes.click(element: other, byId: true, button: .left, count: 1, facts: background).code, .staleElement)
        // Hit-tested into another of the app's windows (a sheet above this one).
        XCTAssertEqual(Routes.click(element: other, byId: false, button: .left, count: 1, facts: background).code, .backgroundUnsupported)
        XCTAssertEqual(Routes.click(element: nil, byId: true, button: .left, count: 1, facts: background).code, .staleElement)
        XCTAssertEqual(Routes.scroll(element: other, facts: background, hasScrollBar: true).code, .staleElement)
        XCTAssertEqual(Routes.setValue(element: other, facts: background).code, .staleElement)
        XCTAssertEqual(Routes.performAction("AXPress", element: other, facts: background).code, .staleElement)
    }

    func testTypingUsesAccessibilityPasswordFieldsIncluded() {
        XCTAssertEqual(Routes.type(element: field, replace: true, facts: background, focusedWindowIsTarget: false), .axSetValue)
        XCTAssertEqual(Routes.type(element: field, replace: false, facts: background, focusedWindowIsTarget: false), .axInsertText(selectAll: false))
        let secure = ElementFacts(role: "AXTextField", subrole: "AXSecureTextField", valueSettable: true, isFocused: true)
        XCTAssertEqual(Routes.type(element: secure, replace: true, facts: background, focusedWindowIsTarget: true), .axSetValue)
        XCTAssertEqual(Routes.type(element: nil, replace: false, facts: background, focusedWindowIsTarget: true).code, .backgroundUnsupported)
    }

    func testTypesIntoTheAppTheUserIsIn() {
        var focused = field
        focused.isFocused = true
        XCTAssertEqual(Routes.type(element: field, replace: false, facts: frontmost, focusedWindowIsTarget: true), .axInsertText(selectAll: false))
        XCTAssertEqual(Routes.type(element: focused, replace: true, facts: frontmost, focusedWindowIsTarget: true), .axSetValue)
        XCTAssertEqual(Routes.setValue(element: field, facts: frontmost), .axSetValue)
        let plain = ElementFacts(role: "AXTextArea", isFocused: true)
        XCTAssertEqual(Routes.type(element: plain, replace: false, facts: frontmost, focusedWindowIsTarget: true), .events)
    }

    func testWebFieldsGetARealEditingInsertion() {
        let web = ElementFacts(role: "AXTextField", focusSettable: true, valueSettable: true, selectedTextSettable: true, inWebArea: true)
        XCTAssertEqual(Routes.type(element: web, replace: true, facts: background, focusedWindowIsTarget: false), .axInsertText(selectAll: true))
        XCTAssertEqual(Routes.type(element: web, replace: false, facts: background, focusedWindowIsTarget: false), .axInsertText(selectAll: false))
        XCTAssertEqual(Routes.setValue(element: web, facts: background), .axInsertText(selectAll: true))
        // Never AXValue on web content, even when it says it is settable.
        var valueOnly = web
        valueOnly.selectedTextSettable = false
        XCTAssertEqual(Routes.type(element: valueOnly, replace: true, facts: background, focusedWindowIsTarget: true).code, .backgroundUnsupported)
        XCTAssertEqual(Routes.setValue(element: valueOnly, facts: background).code, .backgroundUnsupported)
        valueOnly.isFocused = true
        XCTAssertEqual(Routes.type(element: valueOnly, replace: false, facts: background, focusedWindowIsTarget: true), .events)
    }

    func testTypedKeysNeedTheFocusedFieldOfTheFocusedWindow() {
        let plain = ElementFacts(role: "AXTextArea", isFocused: true)
        XCTAssertEqual(Routes.type(element: plain, replace: false, facts: background, focusedWindowIsTarget: true), .events)
        var unfocused = plain
        unfocused.isFocused = false
        XCTAssertEqual(Routes.type(element: unfocused, replace: false, facts: background, focusedWindowIsTarget: true).code, .backgroundUnsupported)
        // Another of the app's windows is focused: make this one main, then route again.
        XCTAssertEqual(Routes.type(element: unfocused, replace: false, facts: background, focusedWindowIsTarget: false), .mainThenEvents)
        XCTAssertEqual(Routes.type(element: nil, replace: false, facts: background, focusedWindowIsTarget: false), .mainThenEvents)
        XCTAssertEqual(Routes.type(element: unfocused, replace: false, facts: WindowFacts(minimized: true), focusedWindowIsTarget: false).code, .backgroundUnsupported)
        XCTAssertEqual(Routes.key(try! key("a"), element: nil, focused: nil, facts: background, focusedWindowIsTarget: false), .mainThenEvents)
        XCTAssertEqual(Routes.key(try! key("a"), element: unfocused, focused: nil, facts: background, focusedWindowIsTarget: false), .mainThenEvents)
        XCTAssertEqual(Routes.mainRefusal.code, .backgroundUnsupported)
        XCTAssertTrue(Routes.mainRefusal.message.contains("focus_window"))
    }

    func testKeysMapToSemanticActionsFirst() throws {
        let confirmable = ElementFacts(role: "AXTextField", actions: ["AXConfirm"], isFocused: true)
        XCTAssertEqual(Routes.key(try key("Return"), element: confirmable, focused: confirmable, facts: WindowFacts(minimized: true), focusedWindowIsTarget: false), .axAction("AXConfirm"))
        XCTAssertEqual(Routes.key(try key("space"), element: button, focused: nil, facts: background, focusedWindowIsTarget: false), .axAction("AXPress"))
        let slider = ElementFacts(role: "AXSlider", actions: ["AXIncrement", "AXDecrement"])
        XCTAssertEqual(Routes.key(try key("Up"), element: slider, focused: nil, facts: background, focusedWindowIsTarget: false), .axAction("AXIncrement"))
        XCTAssertEqual(Routes.key(try key("Left"), element: slider, focused: nil, facts: background, focusedWindowIsTarget: false), .axAction("AXDecrement"))
        // A chord has no semantic equivalent: it needs events, and those need the focused window.
        XCTAssertEqual(Routes.key(try key("cmd+a"), element: confirmable, focused: confirmable, facts: background, focusedWindowIsTarget: true), .events)
        XCTAssertEqual(Routes.key(try key("cmd+a"), element: confirmable, focused: confirmable, facts: background, focusedWindowIsTarget: false), .mainThenEvents)
        XCTAssertEqual(Routes.key(try key("cmd+a"), element: nil, focused: nil, facts: frontmost, focusedWindowIsTarget: true), .events)
        XCTAssertEqual(Routes.key(try key("cmd+a"), element: nil, focused: nil, facts: WindowFacts(appHidden: true), focusedWindowIsTarget: true).code, .backgroundUnsupported)
        let secure = ElementFacts(role: "AXSecureTextField", isFocused: true)
        XCTAssertEqual(Routes.key(try key("a"), element: secure, focused: secure, facts: background, focusedWindowIsTarget: true), .events)
    }

    func testKeysReachTheFieldOfTheAppTheUserIsIn() throws {
        let typing = ElementFacts(role: "AXTextField", actions: ["AXConfirm"], focusSettable: true, isFocused: true)
        XCTAssertEqual(Routes.key(try key("Return"), element: typing, focused: typing, facts: frontmost, focusedWindowIsTarget: true), .axAction("AXConfirm"))
        XCTAssertEqual(Routes.key(try key("a"), element: typing, focused: typing, facts: frontmost, focusedWindowIsTarget: true), .events)
        XCTAssertEqual(Routes.performAction("AXConfirm", element: typing, facts: frontmost), .axAction("AXConfirm"))
    }

    func testKeysGoWhereTheAppSendsThemNotWhereTheAgentPointed() throws {
        // A button that is not focused, while a field is: the keys would land in the field.
        let secure = ElementFacts(role: "AXTextField", subrole: "AXSecureTextField", isFocused: true)
        for name in ["cmd+backspace", "a", "Tab"] {
            let plan = Routes.key(try key(name), element: button, focused: secure, facts: background, focusedWindowIsTarget: true)
            XCTAssertNotEqual(plan, .events, name)
            XCTAssertEqual(plan.code, .backgroundUnsupported, name)
        }
        // No element named: the keys go to the focused element, a password field too.
        XCTAssertEqual(Routes.key(try key("a"), element: nil, focused: secure, facts: background, focusedWindowIsTarget: true), .events)
        let other = ElementFacts(role: "AXTextArea", isFocused: true)
        XCTAssertEqual(Routes.key(try key("a"), element: nil, focused: other, facts: background, focusedWindowIsTarget: true), .events)
    }

    func testCopyAndPasteAreAllowed() throws {
        let text = ElementFacts(role: "AXTextArea", isFocused: true)
        for name in ["cmd+c", "cmd+x", "cmd+v", "cmd+shift+v", "cmd+alt+shift+v", "cmd+C", "ctrl+v"] {
            XCTAssertEqual(Routes.key(try key(name), element: text, focused: text, facts: background, focusedWindowIsTarget: true), .events, name)
        }
        let copy = "Name:Copy\nTarget:0x0\nSelector:(null)"
        XCTAssertNil(Routes.actionRefusal(copy, role: "AXButton"))
        XCTAssertEqual(Routes.performAction(copy, element: ElementFacts(role: "AXButton", actions: [copy]), facts: background), .axAction(copy))
    }

    func testPasteGoesAsKeysOrThroughTheMenuItem() {
        let text = ElementFacts(role: "AXTextArea", isFocused: true)
        XCTAssertEqual(Routes.paste(element: text, facts: background, focusedWindowIsTarget: true), .events)
        XCTAssertEqual(Routes.paste(element: nil, facts: frontmost, focusedWindowIsTarget: true), .events)
        XCTAssertEqual(Routes.paste(element: text, facts: background, focusedWindowIsTarget: false), .mainThenEvents)
        // Keys cannot reach a minimized window, but the app's Paste menu item pastes into its focused one.
        XCTAssertEqual(Routes.paste(element: text, facts: WindowFacts(minimized: true), focusedWindowIsTarget: true), .pasteMenuItem)
        XCTAssertEqual(Routes.paste(element: text, facts: WindowFacts(minimized: true), focusedWindowIsTarget: false).code, .backgroundUnsupported)
        let secure = ElementFacts(role: "AXTextField", subrole: "AXSecureTextField", isFocused: true)
        XCTAssertEqual(Routes.paste(element: secure, facts: background, focusedWindowIsTarget: true), .events)
        var gone = text
        gone.inTargetWindow = false
        XCTAssertEqual(Routes.paste(element: gone, facts: background, focusedWindowIsTarget: true).code, .staleElement)
        XCTAssertEqual(Routes.paste(element: text, facts: WindowFacts(appSuspended: true), focusedWindowIsTarget: true).code, .appSuspended)
    }

    func testDragsArePostedEventsBetweenLiveEnds() {
        XCTAssertEqual(Routes.drag(from: nil, to: nil, facts: background), .events)
        XCTAssertEqual(Routes.drag(from: button, to: nil, facts: frontmost), .events)
        var gone = button
        gone.inTargetWindow = false
        XCTAssertEqual(Routes.drag(from: nil, to: gone, facts: background).code, .staleElement)
        let path = DragPath.points(from: (0, 0), to: (120, -60), steps: 12)
        XCTAssertEqual(path.count, 12)
        XCTAssertEqual(path.first?.x, 10)
        XCTAssertEqual(path.last?.x, 120)
        XCTAssertEqual(path.last?.y, -60)
    }

    func testSelectsTextByContent() {
        let value = "one two one three one"
        XCTAssertEqual(TextSelection.find("one", in: value).map { [$0.location, $0.length] }, [0, 3])
        XCTAssertEqual(TextSelection.find("one", in: value, prefix: "two ").map { [$0.location, $0.length] }, [8, 3])
        XCTAssertEqual(TextSelection.find("one", in: value, suffix: "").map { [$0.location, $0.length] }, [0, 3])
        XCTAssertEqual(TextSelection.find("one", in: value, prefix: "three").map { [$0.location, $0.length] }, [18, 3])
        XCTAssertEqual(TextSelection.find("ONE", in: value, prefix: "two").map { [$0.location, $0.length] }, [8, 3])
        XCTAssertNil(TextSelection.find("four", in: value))
        XCTAssertNil(TextSelection.find("one", in: value, prefix: "nine"))
        XCTAssertNil(TextSelection.find("", in: value))
        // UTF-16 offsets, as AXSelectedTextRange counts them.
        XCTAssertEqual(TextSelection.find("b", in: "😀 b").map { [$0.location, $0.length] }, [3, 1])
        let match = (location: 8, length: 3)
        XCTAssertEqual([TextSelection.selection(match, kind: .cursorBefore)].map { [$0.location, $0.length] }, [[8, 0]])
        XCTAssertEqual([TextSelection.selection(match, kind: .cursorAfter)].map { [$0.location, $0.length] }, [[11, 0]])
        XCTAssertEqual(TextSelection.Kind(rawValue: "cursor_after"), .cursorAfter)
        let area = ElementFacts(role: "AXTextArea")
        XCTAssertNil(Routes.selectTextRefusal(element: area, facts: frontmost, rangeSettable: true))
        XCTAssertEqual(Routes.selectTextRefusal(element: area, facts: background, rangeSettable: false)?.code, .backgroundUnsupported)
        XCTAssertNil(Routes.selectTextRefusal(element: ElementFacts(role: "AXSecureTextField"), facts: background, rangeSettable: true))
    }

    func testModifiersForClicks() throws {
        XCTAssertEqual(try Keys.modifiers(""), [])
        XCTAssertEqual(try Keys.modifiers("cmd"), .command)
        XCTAssertEqual(try Keys.modifiers("cmd+shift"), [.command, .shift])
        XCTAssertEqual(try Keys.modifiers(" Alt + ctrl "), [.option, .control])
        XCTAssertThrowsError(try Keys.modifiers("cmd+a"))
        XCTAssertThrowsError(try Keys.modifiers("cmd+"))
    }

    func testWaitsForTheUserToPause() {
        XCTAssertTrue(UserPause.needed(frontmost))
        XCTAssertFalse(UserPause.needed(background))
        XCTAssertEqual(UserPause.step(idle: 1.5, waited: 0), .go)
        XCTAssertEqual(UserPause.step(idle: 30, waited: 9.9), .go)
        XCTAssertEqual(UserPause.step(idle: 1.4, waited: 0), .wait(0.1), accuracy: 0.001)
        XCTAssertEqual(UserPause.step(idle: 0, waited: 2), .wait(0.25))
        XCTAssertEqual(UserPause.step(idle: 0.2, waited: 10), .giveUp)
        XCTAssertNil(UserPause.note(waited: 0, app: "Helium"))
        XCTAssertEqual(UserPause.note(waited: 2.06, app: "Helium"), "Waited 2.1 s for the user to pause in Helium.")
        XCTAssertEqual(UserPause.refusal(app: "Helium").code, .backgroundUnsupported)
        XCTAssertTrue(UserPause.refusal(app: "Helium").message.contains("the user kept working in Helium"))
    }

    func testScrollFallsBackToTheScrollBar() {
        XCTAssertEqual(Routes.scroll(element: nil, facts: background, hasScrollBar: true), .events)
        XCTAssertEqual(Routes.scroll(element: nil, facts: WindowFacts(minimized: true), hasScrollBar: true), .axScrollBar)
    }

    func testASuspendedAppStillGetsNothing() throws {
        let suspended = WindowFacts(appSuspended: true)
        XCTAssertEqual(Routes.click(element: button, byId: true, button: .left, count: 1, facts: suspended).code, .appSuspended)
        XCTAssertEqual(Routes.type(element: field, replace: false, facts: suspended, focusedWindowIsTarget: true).code, .appSuspended)
        XCTAssertEqual(Routes.key(try key("Return"), element: button, focused: nil, facts: suspended, focusedWindowIsTarget: true).code, .appSuspended)
        XCTAssertEqual(Routes.scroll(element: nil, facts: suspended, hasScrollBar: true).code, .appSuspended)
        XCTAssertEqual(Routes.setValue(element: field, facts: suspended).code, .appSuspended)
        XCTAssertEqual(Routes.performAction("AXPress", element: button, facts: suspended).code, .appSuspended)
    }
}

final class EffectTests: XCTestCase {
    func testIgnoredEventsNeedAnImageToProveIt() {
        let still = Fingerprint(focused: "AXTextArea@1,2,3,4", value: "hi", image: 42)
        XCTAssertTrue(Effect.eventsIgnored(before: still, after: still))
        var changed = still
        changed.image = 43
        XCTAssertFalse(Effect.eventsIgnored(before: still, after: changed))
        changed = still
        changed.value = "hi!"
        XCTAssertFalse(Effect.eventsIgnored(before: still, after: changed))
        // Without Screen Recording there is no image, and a click may have worked without changing focus or value.
        let blind = Fingerprint(focused: "AXButton", value: nil)
        XCTAssertFalse(Effect.eventsIgnored(before: blind, after: blind))
        XCTAssertEqual(Effect.ignoredRefusal("click").code, .backgroundUnsupported)
    }

    func testWritesMustReadBack() {
        XCTAssertTrue(Effect.writeLanded(text: "hello", replace: true, before: "old", after: "hello"))
        XCTAssertFalse(Effect.writeLanded(text: "hello", replace: true, before: "old", after: "old"))
        XCTAssertTrue(Effect.writeLanded(text: "lo", replace: false, before: "hel", after: "hello"))
        XCTAssertFalse(Effect.writeLanded(text: "lo", replace: false, before: "hel", after: "hel"))
        // Already there before: the value must still have changed.
        XCTAssertFalse(Effect.writeLanded(text: "a", replace: false, before: "a", after: "a"))
        XCTAssertTrue(Effect.writeLanded(text: "a", replace: false, before: "a", after: "aa"))
        XCTAssertTrue(Effect.writeLanded(text: "x", replace: true, before: nil, after: nil))
    }
}

final class ForegroundCheckTests: XCTestCase {
    let before = ForegroundSample(frontmostPid: 10, cursorX: 5, cursorY: 5, pasteboardChangeCount: 7)

    func sample(pid: Int32? = 10, x: Double = 5, y: Double = 5, paste: Int = 7) -> ForegroundSample {
        ForegroundSample(frontmostPid: pid, cursorX: x, cursorY: y, pasteboardChangeCount: paste)
    }

    func testNothingChanged() {
        XCTAssertNil(ForegroundCheck.focusChange(before: before, after: before, targetPid: 20))
    }

    func testAnAppComingToTheFrontGetsTheFocusHandedBackWithoutUserInput() {
        let target = ForegroundCheck.focusChange(before: before, after: sample(pid: 20), targetPid: 20)
        XCTAssertEqual(target, FocusChange(pid: 20, isTarget: true, restoreFocusTo: 10))
        // A link that opened the browser.
        let browser = ForegroundCheck.focusChange(before: before, after: sample(pid: 30), targetPid: 20)
        XCTAssertEqual(browser, FocusChange(pid: 30, isTarget: false, restoreFocusTo: 10))
        // Something activated and handed focus back before the after sample.
        XCTAssertEqual(
            ForegroundCheck.focusChange(before: before, after: before, targetPid: 20, activatedPids: [40, 10]),
            FocusChange(pid: 40, isTarget: false, restoreFocusTo: 10)
        )
        XCTAssertEqual(target?.note(name: "Helium", returned: true), "Helium came to the front during this action; Klein gave the focus back to the app the user had in front.")
        XCTAssertTrue(target?.note(name: "Helium", returned: false).contains("could not give the focus back") == true)
    }

    func testTheUsersKeysOrClicksKeepTheFocusWhereItIs() {
        // The user switching apps themselves is theirs, not Klein's.
        XCTAssertNil(ForegroundCheck.focusChange(before: before, after: sample(pid: 30), targetPid: 20, activatedPids: [30], userInput: true))
        // The target coming forward is reported, but the focus stays with a user who is active.
        let change = ForegroundCheck.focusChange(before: before, after: sample(pid: 20), targetPid: 20, userInput: true)
        XCTAssertEqual(change, FocusChange(pid: 20, isTarget: true, restoreFocusTo: nil, userInput: true))
        XCTAssertTrue(change?.note(name: "Helium", returned: false).contains("left the focus where it is") == true)
    }

    func testThePointerAndTheClipboardAreNotViolations() {
        // Paste changes the clipboard on purpose, and Klein never warps the pointer: only the user moves it.
        XCTAssertNil(ForegroundCheck.focusChange(before: before, after: sample(paste: 8), targetPid: 20))
        XCTAssertNil(ForegroundCheck.focusChange(before: before, after: sample(x: 100, y: 100), targetPid: 20))
    }

    func testActingOnTheAppInFrontIsNoChange() {
        let inFront = ForegroundSample(frontmostPid: 20, cursorX: 0, cursorY: 0)
        XCTAssertNil(ForegroundCheck.focusChange(before: inFront, after: inFront, targetPid: 20, activatedPids: [20]))
    }
}

extension UserPause.Step {
    var seconds: Double? {
        if case let .wait(seconds) = self { return seconds }
        return nil
    }
}

func XCTAssertEqual(_ step: UserPause.Step, _ expected: UserPause.Step, accuracy: Double, file: StaticString = #filePath, line: UInt = #line) {
    guard let got = step.seconds, let want = expected.seconds else { return XCTAssertEqual(step, expected, file: file, line: line) }
    XCTAssertEqual(got, want, accuracy: accuracy, file: file, line: line)
}

extension Plan {
    var code: ErrorCode? {
        if case let .refuse(code, _) = self { return code }
        return nil
    }

    var message: String {
        if case let .refuse(_, message) = self { return message }
        return ""
    }
}
