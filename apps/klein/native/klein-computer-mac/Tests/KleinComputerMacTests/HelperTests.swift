import AppKit
import CoreGraphics
import XCTest
@testable import KleinComputerCore
@testable import KleinComputerMac

/// Runs one request on a worker thread, as the real helper does, while the
/// main run loop turns (NSWorkspace only updates while it runs).
func call(_ helper: Helper, _ request: JSON, timeout: TimeInterval = 30) throws -> JSON {
    let box = Box<String>()
    let line = request.serialized()
    DispatchQueue.global().async { box.value = helper.handle(line) }
    let deadline = Date().addingTimeInterval(timeout)
    while box.value == nil, Date() < deadline {
        RunLoop.main.run(until: Date().addingTimeInterval(0.01))
    }
    guard let response = box.value else { throw HelperError(.timeout, "no answer to \(line)") }
    return try JSON.parse(response)
}

func errorCode(_ response: JSON) -> String? { response["error"]?["code"]?.string }

/// What works on any Mac, including GitHub's runners, which grant no Accessibility or Screen Recording.
final class HelperProtocolTests: XCTestCase {
    func testAnswersBadLinesWithANullId() throws {
        let response = try JSON.parse(Helper().handle("not json"))
        XCTAssertEqual(response["id"], .null)
        XCTAssertEqual(response["ok"], false)
        XCTAssertEqual(errorCode(response), "INVALID_ARGUMENT")
    }

    func testAnswersUnknownCommands() throws {
        let response = try call(Helper(), ["id": 1, "cmd": "warp_pointer"])
        XCTAssertEqual(response["id"], 1)
        XCTAssertEqual(errorCode(response), "UNKNOWN_COMMAND")
    }

    func testReportsPermissionsWithoutPrompting() throws {
        let response = try call(Helper(), ["id": "s", "cmd": "status"])
        XCTAssertEqual(response["ok"], true)
        XCTAssertEqual(response["result"]?["accessibility"]?.bool, Permissions.accessibility)
        XCTAssertEqual(response["result"]?["screen_recording"]?.bool, Permissions.screenRecording)
        XCTAssertEqual(response["result"]?["protocol"], JSON(protocolVersion))
    }

    func testHelloRecordsKleinsProcesses() throws {
        let helper = Helper()
        let response = try call(helper, ["id": 1, "cmd": "hello", "args": ["klein_pids": [4242, 4243]]])
        XCTAssertEqual(response["ok"], true)
        XCTAssertEqual(helper.kleinPids, [4242, 4243])
        XCTAssertEqual(errorCode(try call(helper, ["id": 2, "cmd": "hello", "args": ["klein_pids": ["x"]]])), "INVALID_ARGUMENT")
    }

    func testHelloRestoresTheAppsKleinKeptSuspended() throws {
        let helper = Helper()
        let response = try call(helper, ["id": 1, "cmd": "hello", "args": ["suspended": [["pid": 4242, "reason": "TextEdit came to the front"]]]])
        XCTAssertEqual(response["ok"], true, "\(response)")
        XCTAssertEqual(helper.suspended[4242], "TextEdit came to the front")
        XCTAssertTrue(helper.eventsDisabled.contains(4242))
        XCTAssertEqual(try call(helper, ["id": 2, "cmd": "status"])["result"]?["suspended"], [4242])
        let resumed = try call(helper, ["id": 3, "cmd": "resume", "args": ["pid": 4242]])
        XCTAssertEqual(resumed["result"]?["suspended"], [])
        XCTAssertFalse(helper.eventsDisabled.contains(4242))
        XCTAssertEqual(errorCode(try call(helper, ["id": 4, "cmd": "hello", "args": ["suspended": [["pid": -1]]]])), "INVALID_ARGUMENT")
    }

    func testListsBlockedWindowsWithoutTitlesOrFrames() throws {
        let pids = Set(Windows.all().map(\.pid))
        let response = try call(Helper(kleinPids: pids), ["id": 1, "cmd": "list_windows"])
        let windows = try XCTUnwrap(response["result"]?["windows"]?.array, "\(response)")
        print("windows listed with every app blocked: \(windows.count)")
        for window in windows where window["pid"]?.int.map({ pids.contains(pid_t($0)) }) == true {
            XCTAssertNotNil(window["block_reason"], "\(window)")
            XCTAssertNil(window["title"], "\(window)")
            XCTAssertNil(window["x"], "\(window)")
            XCTAssertNil(window["height"], "\(window)")
        }
    }

    func testNeverHandsOutTheClipboard() throws {
        let response = try call(Helper(), ["id": 1, "cmd": "clipboard", "args": ["window_id": 1]])
        XCTAssertEqual(errorCode(response), "BACKGROUND_UNSUPPORTED")
        XCTAssertTrue(response["error"]?["message"]?.string?.contains("paste") == true, "\(response)")
    }

    func testAddsNotesToTheResult() {
        let helper = Helper()
        XCTAssertEqual(helper.withNotes(["route": "events"]), ["route": "events"])
        helper.notes = ["Waited 2.1 s for the user to pause in Helium."]
        XCTAssertEqual(helper.withNotes(["route": "events"]), ["route": "events", "note": "Waited 2.1 s for the user to pause in Helium."])
        helper.notes.append("Helium came to the front.")
        XCTAssertEqual(
            helper.withNotes(["note": "First."])["note"],
            "First. Waited 2.1 s for the user to pause in Helium. Helium came to the front."
        )
    }

    func testRefusesWindowsThatDoNotExist() throws {
        let helper = Helper()
        for command in [
            "get_window_state", "click", "type_text", "press_key", "scroll", "set_value", "perform_action", "close_window",
            "drag", "paste", "select_text", "focus_window",
        ] {
            let response = try call(helper, ["id": 1, "cmd": .string(command), "args": ["window_id": 4_000_000_000, "x": 1, "y": 1, "text": "a", "keys": "a"]])
            XCTAssertEqual(errorCode(response), "NO_SUCH_WINDOW", command)
        }
        XCTAssertEqual(errorCode(try call(helper, ["id": 1, "cmd": "click", "args": [:]])), "INVALID_ARGUMENT")
    }

    func testListsInstalledAppsWithTheirPolicy() throws {
        let response = try call(Helper(), ["id": 1, "cmd": "list_apps", "args": ["query": "finder"]])
        let apps = try XCTUnwrap(response["result"]?["apps"]?.array)
        let finder = try XCTUnwrap(apps.first { $0["app_id"]?.string == "com.apple.finder" })
        XCTAssertEqual(finder["app_class"]?.string, "file-manager")
        XCTAssertNil(finder["block_reason"])
        let keychain = try call(Helper(), ["id": 2, "cmd": "list_apps", "args": ["query": "keychain"]])
        for app in keychain["result"]?["apps"]?.array ?? [] where app["app_id"]?.string == "com.apple.keychainaccess" {
            XCTAssertEqual(app["block_reason"]?.string, "password-manager")
        }
    }

    func testListsWindowsWithoutPermissions() throws {
        let response = try call(Helper(), ["id": 1, "cmd": "list_windows"])
        XCTAssertEqual(response["ok"], true, "\(response)")
        for window in response["result"]?["windows"]?.array ?? [] {
            XCTAssertNotNil(window["window_id"]?.int)
            XCTAssertNotNil(window["pid"]?.int)
        }
    }

    func testRefusesToLaunchBlockedApps() throws {
        let response = try call(Helper(), ["id": 1, "cmd": "launch_app", "args": ["app_id": "com.apple.keychainaccess"]])
        XCTAssertEqual(errorCode(response), "APP_BLOCKED")
    }

    func testACancelledRequestOpensNothing() throws {
        let helper = Helper()
        // Klein's {"cancel": id} came in before the worker got to the request.
        helper.cancellation.cancel(7)
        let response = try call(helper, ["id": 7, "cmd": "launch_app", "args": ["app_id": "com.apple.TextEdit"]])
        XCTAssertEqual(errorCode(response), "FAILED", "\(response)")
        XCTAssertTrue(response["error"]?["message"]?.string?.hasPrefix("stopped before") == true, "\(response)")
        // An older cancel does not reach the next request.
        XCTAssertEqual(try call(helper, ["id": 8, "cmd": "status"])["ok"], true)
    }

    func testActionsNeedAccessibility() throws {
        try XCTSkipIf(Permissions.accessibility, "this Mac granted Accessibility")
        // Any real window will do: the permission check comes before anything touches it.
        guard let window = Windows.all().first(where: { Policy.hardBlock(Apps.identity($0.pid)) == nil }) else {
            throw XCTSkip("no windows on this Mac")
        }
        let response = try call(Helper(), ["id": 1, "cmd": "click", "args": ["window_id": JSON(Int(window.id)), "x": 1, "y": 1]])
        XCTAssertEqual(errorCode(response), "PERMISSION_REQUIRED")
    }
}

final class InputTests: XCTestCase {
    let us = KeyLayout.usANSI

    func testClicksNameTheTargetWindowAndCarryNoModifiers() throws {
        let frame = Rect(x: 100, y: 200, width: 400, height: 300)
        let events = try Input.clickEvents(windowId: 777, frame: frame, at: CGPoint(x: 110, y: 220), button: .left, count: 2)
        XCTAssertEqual(events.map(\.type), [.mouseMoved, .leftMouseDown, .leftMouseUp, .leftMouseDown, .leftMouseUp])
        XCTAssertEqual(events.map { $0.getIntegerValueField(.mouseEventClickState) }, [0, 1, 1, 2, 2])
        for event in events {
            XCTAssertEqual(event.getIntegerValueField(Input.windowNumberField), 777)
            XCTAssertEqual(event.getIntegerValueField(.mouseEventWindowUnderMousePointer), 777)
            XCTAssertEqual(event.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent), 777)
            XCTAssertEqual(event.location, CGPoint(x: 110, y: 220))
            XCTAssertTrue(event.flags.intersection([.maskShift, .maskControl, .maskAlternate, .maskCommand]).isEmpty)
        }
        let middle = try Input.clickEvents(windowId: 9, frame: frame, at: CGPoint(x: 110, y: 220), button: .middle, count: 1)
        XCTAssertEqual(middle.map(\.type), [.mouseMoved, .otherMouseDown, .otherMouseUp])
        XCTAssertEqual(middle[1].getIntegerValueField(.mouseEventButtonNumber), 2)
        // AppKit's window coordinates start at the window's bottom-left corner.
        XCTAssertEqual(Input.windowPoint(CGPoint(x: 110, y: 220), frame: frame), NSPoint(x: 10, y: 280))
    }

    func testModifierClicksCarryTheirFlagsOnEveryEvent() throws {
        let frame = Rect(x: 100, y: 200, width: 400, height: 300)
        let events = try Input.clickEvents(
            windowId: 777, frame: frame, at: CGPoint(x: 110, y: 220), button: .right, count: 1, modifiers: [.command, .shift]
        )
        XCTAssertEqual(events.map(\.type), [.mouseMoved, .rightMouseDown, .rightMouseUp])
        XCTAssertEqual(events[1].getIntegerValueField(.mouseEventButtonNumber), 1)
        for event in events {
            XCTAssertEqual(event.flags.intersection([.maskShift, .maskControl, .maskAlternate, .maskCommand]), [.maskCommand, .maskShift])
            XCTAssertEqual(event.getIntegerValueField(Input.windowNumberField), 777)
        }
    }

    func testDragsPressMoveAndReleaseInTheWindow() throws {
        let frame = Rect(x: 100, y: 200, width: 400, height: 300)
        let events = try Input.dragEvents(windowId: 55, frame: frame, from: CGPoint(x: 120, y: 220), to: CGPoint(x: 240, y: 280), steps: 12)
        XCTAssertEqual(events.count, 15)
        XCTAssertEqual(events.map(\.type), [.mouseMoved, .leftMouseDown] + Array(repeating: .leftMouseDragged, count: 12) + [.leftMouseUp])
        XCTAssertEqual(events[2].location, CGPoint(x: 130, y: 225))
        XCTAssertEqual(events[2].getIntegerValueField(.mouseEventDeltaX), 10)
        XCTAssertEqual(events[13].location, CGPoint(x: 240, y: 280))
        XCTAssertEqual(events.last?.location, CGPoint(x: 240, y: 280))
        for event in events {
            XCTAssertEqual(event.getIntegerValueField(Input.windowNumberField), 55)
            XCTAssertTrue(event.flags.intersection([.maskShift, .maskControl, .maskAlternate, .maskCommand]).isEmpty)
        }
    }

    func testAHeldPressWaitsBeforeTheRelease() throws {
        let frame = Rect(x: 0, y: 0, width: 400, height: 300)
        let events = try Input.clickEvents(windowId: 9, frame: frame, at: CGPoint(x: 10, y: 10), button: .left, count: 1)
        var times: [Date] = []
        _ = Input.post(events, gap: 0, hold: 150_000, stop: { false }, send: { _ in times.append(Date()) })
        XCTAssertEqual(times.count, 3)
        XCTAssertGreaterThanOrEqual(times[2].timeIntervalSince(times[1]), 0.14)
        XCTAssertLessThan(times[1].timeIntervalSince(times[0]), 0.1)
    }

    func testStopDuringAHeldDragReleasesTheButtonAtOnce() throws {
        let frame = Rect(x: 0, y: 0, width: 400, height: 300)
        let events = try Input.dragEvents(windowId: 9, frame: frame, from: CGPoint(x: 10, y: 10), to: CGPoint(x: 200, y: 100), steps: 12, modifiers: [])
        var sent: [CGEventType] = []
        let start = Date()
        var asked = 0
        // Stop arrives during the 5 s hold.
        let posted = Input.post(events, gap: 0, hold: 5_000_000, stop: { asked += 1; return asked > 2 }, send: { sent.append($0.type) })
        XCTAssertLessThan(Date().timeIntervalSince(start), 0.5)
        XCTAssertEqual(sent, [.mouseMoved, .leftMouseDown, .leftMouseUp])
        XCTAssertEqual(posted, 2)
    }

    func testPageScrollsGoAsPixelSteps() throws {
        let events = try Input.pixelScrollEvents(windowId: 9, at: CGPoint(x: 5, y: 6), dx: 0, dy: 500, step: 120)
        XCTAssertEqual(events.count, 5)
        let total = events.map { $0.getIntegerValueField(.scrollWheelEventPointDeltaAxis1) }.reduce(0, +)
        XCTAssertEqual(total, -500)
        XCTAssertTrue(events.allSatisfy { $0.getIntegerValueField(.scrollWheelEventIsContinuous) == 1 })
    }

    func testMarkdownPastesAsRichText() throws {
        let rich = try Pasteboard.markdown("Hello **bold** and *it* and `code`.\n\n- one\n- two\n\n1. first\n2. second\n\n[link](https://example.com)")
        XCTAssertEqual(rich.string, "Hello bold and it and code.\n\n• one\n• two\n\n1. first\n2. second\n\nlink")
        let boldAt = (rich.string as NSString).range(of: "bold").location
        let bold = rich.attribute(.font, at: boldAt, effectiveRange: nil) as? NSFont
        XCTAssertTrue(bold.map { NSFontManager.shared.traits(of: $0).contains(.boldFontMask) } == true)
        let linkAt = (rich.string as NSString).range(of: "link").location
        XCTAssertEqual(rich.attribute(.link, at: linkAt, effectiveRange: nil) as? URL, URL(string: "https://example.com"))
        let content = try Pasteboard.content("# Title\n\nBody", format: .md)
        XCTAssertEqual(content.string, "Title\n\nBody")
        XCTAssertTrue(content.html?.contains("Body") == true)
        XCTAssertNotNil(content.rtf)
        let html = try Pasteboard.content("<p>Hi <b>there</b></p>", format: .html)
        XCTAssertEqual(html.html, "<p>Hi <b>there</b></p>")
        XCTAssertEqual(html.string.trimmingCharacters(in: .whitespacesAndNewlines), "Hi there")
        XCTAssertEqual(try Pasteboard.content("plain", format: .text).string, "plain")
    }

    func testKeysCarryExactlyTheirModifiers() throws {
        let events = try Input.keyEvents(try Keys.parse("cmd+shift+t", layout: us))
        XCTAssertEqual(events.count, 2)
        XCTAssertEqual(events.map(\.type), [.keyDown, .keyUp])
        for event in events {
            XCTAssertEqual(event.getIntegerValueField(.keyboardEventKeycode), 0x11)
            XCTAssertEqual(event.flags.intersection([.maskShift, .maskControl, .maskAlternate, .maskCommand]), [.maskCommand, .maskShift])
        }
    }

    func testTextIsUnicodeAndScrollIsAimedAtTheWindow() throws {
        let events = try Input.textEvents("héllo")
        XCTAssertEqual(events.count, 2)
        let scroll = try Input.scrollEvent(windowId: 9, at: CGPoint(x: 5, y: 6), dx: 0, dy: 3)
        XCTAssertEqual(scroll.getIntegerValueField(.scrollWheelEventDeltaAxis1), -3)
        XCTAssertEqual(scroll.location, CGPoint(x: 5, y: 6))
    }

    func testAStopEndsPostingBetweenKeyPressesNeverWithinOne() throws {
        // 100 characters: five chunks, ten events.
        let events = try Input.textEvents(String(repeating: "abcdefghij", count: 10))
        XCTAssertEqual(events.count, 10)
        var sent: [CGEventType] = []
        var asked = 0
        let posted = Input.post(events, gap: 0, stop: {
            asked += 1
            return asked == 2
        }, send: { sent.append($0.type) })
        // Asked before the second and third press; the third is never sent, and nothing after it.
        XCTAssertEqual(posted, 4)
        XCTAssertEqual(sent, [.keyDown, .keyUp, .keyDown, .keyUp])
        XCTAssertEqual(asked, 2)
        var all = 0
        XCTAssertEqual(Input.post(events, gap: 0, stop: { false }, send: { _ in all += 1 }), events.count)
        XCTAssertEqual(all, events.count)
    }

    func testReadsTheCurrentKeyboardLayout() throws {
        guard let layouts = KeyboardLayouts.current() else { throw XCTSkip("no keyboard layout in this session") }
        XCTAssertFalse(layouts.layout.strokes.isEmpty)
        // The ASCII-capable layout always types Latin letters.
        XCTAssertNotNil(layouts.shortcuts.stroke(for: "a"))
        XCTAssertTrue(try Keys.parse("cmd+z", layout: layouts.layout, shortcutLayout: layouts.shortcuts).modifiers.contains(.command))
    }
}
