import AppKit
import CoreGraphics
import Vision
import XCTest
@testable import KleinComputerCore
@testable import KleinComputerMac

/// The background guarantee on a real app. These need Accessibility (and the
/// screenshot test Screen Recording) granted to the process running the tests,
/// and skip without them.
///
/// They open TextEdit behind whatever is in front, act on it, and check that
/// the frontmost app and the pointer never changed, and that the clipboard is
/// as it was (paste borrows it and puts it back).
final class BackgroundTests: XCTestCase {
    var helper: Helper!
    var document: URL?
    var pid: pid_t = 0
    var windowId = 0
    var start = Date()
    var before: ForegroundSample!

    override func setUpWithError() throws {
        print("permissions: accessibility=\(Permissions.accessibility) screen_recording=\(Permissions.screenRecording)")
        try XCTSkipUnless(Permissions.accessibility, "needs Accessibility for the test runner")
        helper = Helper(kleinPids: [getppid()])
        ForegroundMonitor.shared.start()
        // Rich text: "First line", then a large right-aligned marker the capture test looks for.
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("klein-computer-\(UUID().uuidString).rtf")
        try #"{\rtf1\ansi\deff0{\fonttbl{\f0 Helvetica;}}\f0\fs24 First line\par\pard\qr\fs144 KLEINMARK\par}"#
            .write(to: file, atomically: true, encoding: .utf8)
        document = file
        start = Date()
        before = ForegroundMonitor.shared.sample()

        // No restored windows from an earlier run: only this document's.
        let launched = try ok(try call(helper, [
            "id": 1, "cmd": "launch_app",
            "args": ["app_id": "com.apple.TextEdit", "url": .string(file.absoluteString), "args": ["-ApplePersistenceIgnoreState", "YES"]],
        ]))
        pid = pid_t(try XCTUnwrap(launched["pid"]?.int))
        if let note = launched["note"]?.string { print("launch note: \(note)") }
        // The document's own window, by its title: TextEdit may show others first.
        let name = file.deletingPathExtension().lastPathComponent
        let deadline = Date().addingTimeInterval(10)
        while windowId == 0, Date() < deadline {
            let listed = try ok(try call(helper, ["id": 2, "cmd": "list_windows", "args": ["pid": JSON(Int(pid))]]))
            let mine = listed["windows"]?.array?.first { $0["title"]?.string?.contains(name) == true }
            if let id = mine?["window_id"]?.int { windowId = id } else { RunLoop.main.run(until: Date().addingTimeInterval(0.2)) }
        }
        XCTAssertNotEqual(windowId, 0, "TextEdit opened no window for the document")
        if windowId == 0 { windowId = try XCTUnwrap(launched["windows"]?.array?.first?.int, "TextEdit opened no window") }
    }

    override func tearDown() {
        // Wait until TextEdit is gone: the next test's launch would otherwise find the quitting
        // instance and its closing window, or fail to launch while it quits.
        if pid > 0, let app = NSRunningApplication(processIdentifier: pid) {
            kill(pid, SIGCONT)
            app.terminate()
            if !waitForExit(app) {
                app.forceTerminate()
                _ = waitForExit(app)
            }
        }
        if let document { try? FileManager.default.removeItem(at: document) }
        super.tearDown()
    }

    func waitForExit(_ app: NSRunningApplication, seconds: TimeInterval = 5) -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while !app.isTerminated, Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        }
        return app.isTerminated
    }

    func ok(_ response: JSON, file: StaticString = #filePath, line: UInt = #line) throws -> JSON {
        guard response["ok"] == true, let result = response["result"] else {
            XCTFail("\(response)", file: file, line: line)
            throw HelperError(.failed, "request failed")
        }
        return result
    }

    func send(_ command: String, _ args: [String: JSON]) throws -> JSON {
        var full = args
        full["window_id"] = JSON(windowId)
        return try call(helper, ["id": 2, "cmd": .string(command), "args": .object(full)])
    }

    /// The element id of the first line of the tree that contains `text`.
    func element(_ tree: String, _ text: String) throws -> String {
        let line = try XCTUnwrap(tree.split(separator: "\n").first { $0.contains(text) }, "no \(text) in\n\(tree)")
        return String(line.trimmingCharacters(in: .whitespaces).split(separator: " ")[0])
    }

    /// The user's seat is as it was, unless the user (not Klein) used the keyboard or mouse.
    /// After a paste the clipboard's counter moved (Klein wrote it back), so only its text is compared.
    func assertSeatUntouched(clipboardText: String?? = .none, file: StaticString = #filePath, line: UInt = #line) {
        let after = ForegroundMonitor.shared.sample()
        if let clipboardText {
            XCTAssertEqual(NSPasteboard.general.string(forType: .string), clipboardText, "the clipboard was not restored", file: file, line: line)
        } else {
            XCTAssertEqual(after.pasteboardChangeCount, before.pasteboardChangeCount, "the clipboard changed", file: file, line: line)
        }
        guard !ForegroundMonitor.shared.userInput(since: start) else { return }
        XCTAssertEqual(after.frontmostPid, before.frontmostPid, "the frontmost app changed", file: file, line: line)
        XCTAssertEqual(after.cursorX, before.cursorX, accuracy: 0.5, "the pointer moved", file: file, line: line)
        XCTAssertEqual(after.cursorY, before.cursorY, accuracy: 0.5, "the pointer moved", file: file, line: line)
        XCTAssertNotEqual(after.frontmostPid, pid, "TextEdit came to the front", file: file, line: line)
    }

    func testTypesThroughAccessibilityWithoutTouchingTheUsersSeat() throws {
        let state = try ok(try send("get_window_state", ["include_screenshot": false]))
        let tree = try XCTUnwrap(state["tree"]?.string)
        let area = try element(tree, "text area")

        let typed = try ok(try send("type_text", ["element": .string(area), "text": " and more from Klein"]))
        XCTAssertEqual(typed["route"], "accessibility")
        XCTAssertEqual(typed["verified"], true)
        let replaced = try ok(try send("type_text", ["element": .string(area), "text": "Replaced", "replace": true]))
        XCTAssertEqual(replaced["verified"], true)
        let reread = try ok(try send("get_window_state", ["include_screenshot": false, "query": "text area"]))
        XCTAssertTrue(reread["tree"]?.string?.contains("Replaced") == true, "\(reread)")
        assertSeatUntouched()
    }

    /// The text area's element id from a fresh tree, and the element itself.
    func textArea() throws -> (id: String, element: AXUIElement) {
        let state = try ok(try send("get_window_state", ["include_screenshot": false]))
        let id = try element(try XCTUnwrap(state["tree"]?.string), "text area")
        let index = try XCTUnwrap(Int(id.dropFirst()))
        let found = try XCTUnwrap(helper.snapshots[CGWindowID(windowId)]?.elements[index])
        return (id, found)
    }

    func testACancelledRequestSendsNothing() throws {
        let area = try textArea()
        let before = AX.readableValue(area.element)
        // Klein's {"cancel": id} came in before the worker got to the request: guarded refuses before any action.
        helper.cancellation.cancel(9)
        let typed = try call(helper, ["id": 9, "cmd": "type_text", "args": ["window_id": JSON(windowId), "element": .string(area.id), "text": "never"]])
        XCTAssertEqual(errorCode(typed), "FAILED", "\(typed)")
        XCTAssertTrue(typed["error"]?["message"]?.string?.hasPrefix("stopped before") == true, "\(typed)")
        helper.cancellation.cancel(10)
        let clicked = try call(helper, ["id": 10, "cmd": "click", "args": ["window_id": JSON(windowId), "element": .string(area.id)]])
        print("cancelled click: \(clicked)")
        // Unless the route refuses the click outright, it stops before anything is sent.
        if errorCode(clicked) != "BACKGROUND_UNSUPPORTED" {
            XCTAssertEqual(errorCode(clicked), "FAILED", "\(clicked)")
            XCTAssertTrue(clicked["error"]?["message"]?.string?.hasPrefix("stopped before") == true, "\(clicked)")
        }
        XCTAssertEqual(AX.readableValue(area.element), before, "the document changed")
        assertSeatUntouched()
    }

    func testAStopEndsTypingBetweenKeysAndStillChecksTheSeat() throws {
        let area = try textArea()
        let target = try helper.target(Args(["window_id": JSON(windowId)]))
        // 400 key presses (20 characters each), over 6 s of typing; the Stop comes after 50 ms.
        let text = String(repeating: "x", count: 8000)
        let events = try Input.textEvents(text)
        let before = AX.readableValue(area.element)?.count ?? 0
        let id: JSON = 42
        helper.cancellation.begin(id)
        defer { helper.cancellation.end() }
        let box = Box<Result<Void, Error>>()
        let started = Date()
        DispatchQueue.global().async { box.value = Result(catching: { try self.helper.typeKeys(events, into: target) }) }
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.05) { self.helper.cancellation.cancel(id) }
        while box.value == nil, Date().timeIntervalSince(started) < 20 {
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
        let elapsed = Date().timeIntervalSince(started)
        let outcome = try XCTUnwrap(box.value, "the typing never ended")
        XCTAssertThrowsError(try outcome.get()) { error in
            XCTAssertEqual((error as? HelperError)?.code, .failed, "\(error)")
            XCTAssertTrue((error as? HelperError)?.message.hasPrefix("stopped partway through the text") == true, "\(error)")
        }
        // Well before the text was done, and not before the after-check's settle.
        print("stopped typing after \(elapsed) s")
        XCTAssertLessThan(elapsed, 2)
        XCTAssertGreaterThanOrEqual(elapsed, helper.settle)
        let typed = (AX.readableValue(area.element)?.count ?? 0) - before
        print("typed \(typed) of \(text.count) characters before the Stop")
        XCTAssertLessThan(typed, text.count)
        assertSeatUntouched()
    }

    func testPastesAndPutsTheClipboardBack() throws {
        let area = try textArea()
        let clipboard = NSPasteboard.general.string(forType: .string)
        let pasted = try send("paste", ["element": .string(area.id), "text": " pasted by Klein", "format": "text"])
        print("background paste: \(pasted)")
        if pasted["ok"] == true {
            XCTAssertEqual(pasted["result"]?["restored"], true, "\(pasted)")
            XCTAssertTrue(AX.readableValue(area.element)?.contains("pasted by Klein") == true, "the text did not arrive")
        } else {
            XCTAssertEqual(errorCode(pasted), "BACKGROUND_UNSUPPORTED", "\(pasted)")
        }
        assertSeatUntouched(clipboardText: .some(clipboard))
    }

    func testSelectsTextByContent() throws {
        let area = try textArea()
        let selected = try ok(try send("select_text", ["element": .string(area.id), "text": "line", "prefix": "First "]))
        XCTAssertEqual(selected["range"], [6, 4])
        XCTAssertEqual(AX.range(AX.value(area.element, Attr.selectedTextRange)).map { [$0.location, $0.length] }, [6, 4])
        XCTAssertEqual(errorCode(try send("select_text", ["element": .string(area.id), "text": "nowhere"])), "FAILED")
        assertSeatUntouched()
    }

    func testRightClicksAndCopyChordsGoToTheApp() throws {
        let state = try ok(try send("get_window_state", ["include_screenshot": false]))
        let width = try XCTUnwrap(state["width"]?.int)
        let height = try XCTUnwrap(state["height"]?.int)
        let right = try send("click", ["x": JSON(width / 2), "y": JSON(height / 2), "button": "right"])
        print("background right click: \(right)")
        if right["ok"] == true {
            XCTAssertEqual(right["result"]?["route"], "events")
            // Close whatever menu opened.
            _ = try send("press_key", ["keys": "Escape"])
        } else {
            XCTAssertEqual(errorCode(right), "BACKGROUND_UNSUPPORTED", "\(right)")
        }
        // Select-all is a chord too; with nothing copied the clipboard stays as it is.
        let selectAll = try send("press_key", ["keys": "cmd+a"])
        print("background cmd+a: \(selectAll)")
        if selectAll["ok"] != true { XCTAssertEqual(errorCode(selectAll), "BACKGROUND_UNSUPPORTED", "\(selectAll)") }
        assertSeatUntouched()
    }

    func testEventsNeverMoveThePointerOrBringTheAppForward() throws {
        let state = try ok(try send("get_window_state", ["include_screenshot": false]))
        let width = try XCTUnwrap(state["width"]?.int)
        let height = try XCTUnwrap(state["height"]?.int)
        // A click in the middle of the document: TextEdit either takes it in the background or ignores it.
        let click = try send("click", ["x": JSON(width / 2), "y": JSON(height / 2)])
        print("background click: \(click)")
        if click["ok"] != true {
            XCTAssertTrue(["BACKGROUND_UNSUPPORTED"].contains(errorCode(click)), "\(click)")
        }
        // Keys are posted to TextEdit's process, for its focused text area.
        _ = try ok(try send("click", ["x": JSON(width / 2), "y": JSON(height / 2)]))
        let key = try send("press_key", ["keys": "End"])
        print("background key: \(key)")
        if key["ok"] != true {
            XCTAssertEqual(errorCode(key), "BACKGROUND_UNSUPPORTED", "\(key)")
        }
        let scroll = try send("scroll", ["x": JSON(width / 2), "y": JSON(height / 2), "dy": 3])
        print("background scroll: \(scroll)")
        if scroll["ok"] != true {
            XCTAssertEqual(errorCode(scroll), "BACKGROUND_UNSUPPORTED", "\(scroll)")
        }
        assertSeatUntouched()
    }

    func testCapturesOnlyTheWindow() throws {
        try XCTSkipUnless(Permissions.screenRecording, "needs Screen Recording for the test runner")
        let state = try ok(try send("get_window_state", ["include_tree": false]))
        let base64 = try XCTUnwrap(state["screenshot"]?.string)
        let data = try XCTUnwrap(Data(base64Encoded: base64))
        let image = try XCTUnwrap(NSBitmapImageRep(data: data))
        XCTAssertEqual(image.pixelsWide, state["width"]?.int)
        XCTAssertEqual(image.pixelsHigh, state["height"]?.int)
        assertSeatUntouched()
    }

    /// Text Vision reads in an image, with normalized boxes (origin bottom-left).
    func recognizedText(_ image: CGImage) throws -> [(text: String, box: CGRect)] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
        return (request.results ?? []).compactMap { observation in
            observation.topCandidates(1).first.map { (text: $0.string, box: observation.boundingBox) }
        }
    }

    func testCapturesTheWholeWindowAtAnySize() throws {
        try XCTSkipUnless(Permissions.screenRecording, "needs Screen Recording for the test runner")
        let id = CGWindowID(windowId)
        let info = try XCTUnwrap(Windows.info(id))
        let native = try Capture.nativeWindow(id)
        print("native capture: \(native.width)x\(native.height) pixels for a \(info.frame.width)x\(info.frame.height) point window")
        XCTAssertEqual(Double(native.width) / Double(native.height), info.frame.width / info.frame.height, accuracy: 0.05)
        XCTAssertGreaterThanOrEqual(Double(native.width), info.frame.width * 0.9)
        // Half the window's size in points: smaller than its backing store on any display, so this
        // capture is scaled. A cropped one would lose the right half, and the right-aligned marker with it.
        let geometry = ShotGeometry(frame: info.frame)
        let width = geometry.pixelWidth / 2
        let height = geometry.pixelHeight / 2
        let small = try Capture.window(id, width: width, height: height)
        XCTAssertEqual(small.width, width)
        XCTAssertEqual(small.height, height)
        let found = try recognizedText(small)
        print("text in the half-size capture: \(found.map { "\($0.text) @ \($0.box)" })")
        let marker = try XCTUnwrap(found.first { $0.text.contains("KLEINMARK") }, "the right-aligned marker is missing from the capture")
        XCTAssertGreaterThan(marker.box.maxX, 0.6, "the marker should sit at the window's right edge")
        assertSeatUntouched()
    }

    func testADoubleClickGoesThroughPostedEvents() throws {
        let state = try ok(try send("get_window_state", ["include_screenshot": false]))
        let tree = try XCTUnwrap(state["tree"]?.string)
        let areaId = try element(tree, "text area")
        let index = try XCTUnwrap(Int(areaId.dropFirst()))
        let area = try XCTUnwrap(helper.snapshots[CGWindowID(windowId)]?.elements[index])
        // Where "First" (characters 0-4) is on screen.
        var range = CFRange(location: 0, length: 5)
        let rangeValue = try XCTUnwrap(AXValueCreate(.cfRange, &range))
        var boundsValue: CFTypeRef?
        XCTAssertEqual(AXUIElementCopyParameterizedAttributeValue(area, "AXBoundsForRange" as CFString, rangeValue, &boundsValue), .success)
        var bounds = CGRect.zero
        let boundsAX = try XCTUnwrap(boundsValue)
        XCTAssertTrue(AXValueGetValue(boundsAX as! AXValue, .cgRect, &bounds))
        let info = try XCTUnwrap(Windows.info(CGWindowID(windowId)))
        let geometry = ShotGeometry(frame: info.frame)
        let x = (Double(bounds.midX) - info.frame.x) * geometry.scale
        let y = (Double(bounds.midY) - info.frame.y) * geometry.scale
        // A text area has no AXOpen, so a double click can only go as posted events.
        let click = try send("click", ["x": JSON(x), "y": JSON(y), "count": 2])
        print("background double click: \(click)")
        if click["ok"] == true {
            XCTAssertEqual(click["result"]?["route"], "events")
            let selection = AX.range(AX.value(area, Attr.selectedTextRange))
            print("selection after the double click: \(String(describing: selection))")
            XCTAssertGreaterThan(selection?.length ?? 0, 0, "the double click selected nothing")
        } else {
            XCTAssertEqual(errorCode(click), "BACKGROUND_UNSUPPORTED", "\(click)")
        }
        assertSeatUntouched()
    }

    func testAHungAppCostsTheHelperSecondsNotMinutes() throws {
        let app = AX.app(pid)
        // A window element copied out of the app element: it has no timeout of its own.
        let window = try XCTUnwrap(AX.window(app: app, id: CGWindowID(windowId)))
        XCTAssertEqual(kill(pid, SIGSTOP), 0)
        defer { kill(pid, SIGCONT) }
        let start = Date()
        let (error, _) = AX.raw(window, Attr.title)
        let elapsed = Date().timeIntervalSince(start)
        print("AX title of a stopped app's window: AXError \(error.rawValue) after \(elapsed) s")
        XCTAssertLessThan(elapsed, Double(AX.messagingTimeout) + 1.5, "the global AX timeout does not apply")
        let listStart = Date()
        let listed = try ok(try call(helper, ["id": 3, "cmd": "list_windows", "args": ["pid": JSON(Int(pid))]]))
        let listElapsed = Date().timeIntervalSince(listStart)
        print("list_windows with a stopped app: \(listElapsed) s, \(listed["windows"]?.array?.count ?? 0) windows")
        XCTAssertLessThan(listElapsed, 3)
    }

    func testNeverReadsABlockedAppsWindows() throws {
        // TextEdit stands in for Klein: its pid is one of Klein's.
        let blocking = Helper(kleinPids: [pid])
        let listed = try ok(try call(blocking, ["id": 4, "cmd": "list_windows", "args": ["pid": JSON(Int(pid))]]))
        let windows = try XCTUnwrap(listed["windows"]?.array)
        XCTAssertFalse(windows.isEmpty, "TextEdit's window is listed, as blocked")
        for window in windows {
            XCTAssertEqual(window["block_reason"], "klein")
            XCTAssertNil(window["title"], "\(window)")
            XCTAssertNil(window["x"], "\(window)")
            XCTAssertNil(window["width"], "\(window)")
        }
        let state = try call(blocking, ["id": 5, "cmd": "get_window_state", "args": ["window_id": JSON(windowId)]])
        XCTAssertEqual(errorCode(state), "APP_BLOCKED")
    }
}
