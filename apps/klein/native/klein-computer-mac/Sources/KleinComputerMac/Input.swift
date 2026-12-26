// Events posted to one process (CGEventPostToPid). They never move the user's
// pointer and never pass through the system's input stream.
//
// - Each event comes from a private event source state, so the user's held
//   modifiers and buttons are not merged in, and carries its flags explicitly
//   (a click's or drag's modifiers, such as Command-click, ride on its mouse
//   events; nothing changes the keyboard's real modifier state).
// - Mouse events are built by AppKit (NSEvent.mouseEvent(...).cgEvent) with
//   the target's window number and a point in that window's own coordinates,
//   the way AppKit itself bridges events to a window. AppKit routes a
//   pid-posted mouse event by that window number (field 51) and drops events
//   whose window number is 0. They also name the window in
//   kCGMouseEventWindowUnderMousePointer and ...ThatCanHandleThisEvent, so
//   nothing routes them by whatever is under the user's real pointer. Right
//   clicks open the app's context menu the same way; drags are a press,
//   interpolated leftMouseDragged events and a release, all aimed at the window.
// - A mouseMoved goes first, so AppKit's hit-testing and tracking areas see
//   the point before the click.
// - Wheel scrolls go in lines, or in pixels for page-sized scrolls.
//
// Nothing here posts to a system-wide tap or warps the pointer.

import AppKit
import CoreGraphics
import Foundation
import KleinComputerCore

enum Input {
    static func source() throws -> CGEventSource {
        guard let source = CGEventSource(stateID: .privateState) else {
            throw HelperError(.failed, "could not create a private event source")
        }
        return source
    }

    /// The window number AppKit routes a mouse event by (what NSEvent.cgEvent fills in from windowNumber).
    static let windowNumberField = CGEventField(rawValue: 51)!

    static func stampWindow(_ event: CGEvent, windowId: CGWindowID) {
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(windowId))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(windowId))
    }

    /// A global point (top-left origin) in a window's own coordinates (bottom-left origin), from its CG frame.
    static func windowPoint(_ point: CGPoint, frame: Rect) -> NSPoint {
        NSPoint(x: Double(point.x) - frame.x, y: frame.height - (Double(point.y) - frame.y))
    }

    /// One mouse event for window `windowId`, built by AppKit so it carries the window number and a window-local point.
    static func mouseEvent(
        _ type: NSEvent.EventType, windowId: CGWindowID, frame: Rect, at point: CGPoint, clickCount: Int, button: CGMouseButton,
        source: CGEventSource, modifiers: Modifiers = []
    ) throws -> CGEvent {
        let local = windowPoint(point, frame: frame)
        let presses: [NSEvent.EventType] = [.leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged]
        let pressed = presses.contains(type)
        let flags = CGEventFlags(rawValue: modifiers.rawValue)
        let built = onMain { () -> CGEvent? in
            NSEvent.mouseEvent(
                with: type, location: local, modifierFlags: NSEvent.ModifierFlags(rawValue: UInt(flags.rawValue)),
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: Int(windowId), context: nil, eventNumber: 0, clickCount: clickCount, pressure: pressed ? 1 : 0
            )?.cgEvent
        }
        guard let event = built else { throw HelperError(.failed, "could not create a mouse event") }
        // The private source state: nothing of the user's held buttons or modifiers, only the click's own.
        event.setSource(source)
        event.location = point
        event.flags = flags
        event.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))
        event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button.rawValue))
        if event.getIntegerValueField(windowNumberField) == 0 {
            event.setIntegerValueField(windowNumberField, value: Int64(windowId))
        }
        stampWindow(event, windowId: windowId)
        return event
    }

    /// The events of a click (a move, then down/up pairs), not yet posted.
    /// `frame` is the window's frame in global points (CGWindowList's).
    static func clickEvents(
        windowId: CGWindowID, frame: Rect, at point: CGPoint, button: MouseButton, count: Int, modifiers: Modifiers = []
    ) throws -> [CGEvent] {
        let kind: (down: NSEvent.EventType, up: NSEvent.EventType, button: CGMouseButton)
        switch button {
        case .left: kind = (.leftMouseDown, .leftMouseUp, .left)
        case .right: kind = (.rightMouseDown, .rightMouseUp, .right)
        case .middle: kind = (.otherMouseDown, .otherMouseUp, .center)
        }
        let source = try source()
        var events: [CGEvent] = []
        let move = try mouseEvent(
            .mouseMoved, windowId: windowId, frame: frame, at: point, clickCount: 0, button: kind.button, source: source, modifiers: modifiers
        )
        events.append(move)
        for index in 1...max(1, min(count, 3)) {
            let down = try mouseEvent(
                kind.down, windowId: windowId, frame: frame, at: point, clickCount: index, button: kind.button, source: source, modifiers: modifiers
            )
            let up = try mouseEvent(
                kind.up, windowId: windowId, frame: frame, at: point, clickCount: index, button: kind.button, source: source, modifiers: modifiers
            )
            events.append(down)
            events.append(up)
        }
        return events
    }

    /// A left-button drag: a move to `from`, a press, `steps` leftMouseDragged
    /// events along the line (each with its delta, which some apps read), and
    /// a release at `to`.
    static func dragEvents(
        windowId: CGWindowID, frame: Rect, from: CGPoint, to: CGPoint, steps: Int = 12, modifiers: Modifiers = []
    ) throws -> [CGEvent] {
        let source = try source()
        func event(_ type: NSEvent.EventType, _ point: CGPoint, clicks: Int) throws -> CGEvent {
            try mouseEvent(type, windowId: windowId, frame: frame, at: point, clickCount: clicks, button: .left, source: source, modifiers: modifiers)
        }
        var events = [try event(.mouseMoved, from, clicks: 0), try event(.leftMouseDown, from, clicks: 1)]
        var last = from
        for step in DragPath.points(from: (Double(from.x), Double(from.y)), to: (Double(to.x), Double(to.y)), steps: steps) {
            let point = CGPoint(x: step.x, y: step.y)
            let dragged = try event(.leftMouseDragged, point, clicks: 1)
            dragged.setIntegerValueField(.mouseEventDeltaX, value: Int64((point.x - last.x).rounded()))
            dragged.setIntegerValueField(.mouseEventDeltaY, value: Int64((point.y - last.y).rounded()))
            events.append(dragged)
            last = point
        }
        events.append(try event(.leftMouseUp, to, clicks: 1))
        return events
    }

    static func keyEvents(_ combo: KeyCombo) throws -> [CGEvent] {
        let source = try source()
        return try [true, false].map { down in
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(combo.keyCode), keyDown: down) else {
                throw HelperError(.failed, "could not create a key event")
            }
            event.flags = CGEventFlags(rawValue: combo.modifiers.rawValue)
            return event
        }
    }

    /// Text as Unicode key events (no key codes, so the keyboard layout does not matter).
    static func textEvents(_ text: String) throws -> [CGEvent] {
        let source = try source()
        var events: [CGEvent] = []
        for chunk in Keys.unicodeChunks(text) {
            for down in [true, false] {
                guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else {
                    throw HelperError(.failed, "could not create a key event")
                }
                event.flags = []
                chunk.withUnsafeBufferPointer { units in
                    event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units.baseAddress)
                }
                events.append(event)
            }
        }
        return events
    }

    /// Wheel steps; positive dy scrolls down, like the Linux backend. With
    /// `.pixel`, dx and dy are points of content. Scroll events keep no window
    /// fields (macOS drops them), so the app routes the event by its location
    /// among its own windows.
    static func scrollEvent(windowId: CGWindowID, at point: CGPoint, dx: Int, dy: Int, unit: CGScrollEventUnit = .line) throws -> CGEvent {
        let source = try source()
        guard let event = CGEvent(
            scrollWheelEvent2Source: source, units: unit, wheelCount: 2, wheel1: Int32(-dy), wheel2: Int32(-dx), wheel3: 0
        ) else {
            throw HelperError(.failed, "could not create a scroll event")
        }
        event.location = point
        event.flags = []
        stampWindow(event, windowId: windowId)
        return event
    }

    /// A long pixel scroll as several wheel events of at most `step` points
    /// each, the way a trackpad delivers one: apps clamp or ignore one huge delta.
    static func pixelScrollEvents(windowId: CGWindowID, at point: CGPoint, dx: Int, dy: Int, step: Int = 120) throws -> [CGEvent] {
        let count = max(1, (max(abs(dx), abs(dy)) + step - 1) / step)
        var events: [CGEvent] = []
        var sentX = 0
        var sentY = 0
        for index in 1...count {
            let x = dx * index / count
            let y = dy * index / count
            events.append(try scrollEvent(windowId: windowId, at: point, dx: x - sentX, dy: y - sentY, unit: .pixel))
            sentX = x
            sentY = y
        }
        return events
    }

    /// Posts events to one process, a little apart so the app sees separate presses.
    /// `stop` is asked before each key press after the first, never between a
    /// key's press and its release, and during a held mouse button, which then
    /// comes up at once; the rest are dropped once it says stop. Returns how
    /// many of `events` were posted before it stopped.
    /// `hold` is how long a mouse button stays down after each press (a held
    /// click, or the pause before a drag starts moving).
    @discardableResult
    static func post(_ events: [CGEvent], to pid: pid_t, gap: useconds_t = 8_000, hold: useconds_t = 0, stop: () -> Bool = { false }) -> Int {
        post(events, gap: gap, hold: hold, stop: stop, send: { $0.postToPid(pid) })
    }

    static let pressTypes: Set<CGEventType> = [.leftMouseDown, .rightMouseDown, .otherMouseDown]
    static let releaseTypes: Set<CGEventType> = [.leftMouseUp, .rightMouseUp, .otherMouseUp]

    /// Sleeps `duration` in steps of at most 50 ms. Returns false when `stop` said stop first.
    static func sleep(_ duration: useconds_t, unless stop: () -> Bool) -> Bool {
        var left = duration
        while left > 0 {
            if stop() { return false }
            let step = min(left, 50_000)
            usleep(step)
            left -= step
        }
        return true
    }

    /// The same, with `send` doing the posting (tests count the events instead).
    static func post(_ events: [CGEvent], gap: useconds_t, hold: useconds_t = 0, stop: () -> Bool, send: (CGEvent) -> Void) -> Int {
        for (index, event) in events.enumerated() {
            if index > 0 {
                if hold > 0, pressTypes.contains(events[index - 1].type) {
                    // A held button waits in short steps, so Stop ends the hold within one,
                    // and then the button still comes up: an app never keeps a press Klein abandoned.
                    if !sleep(hold, unless: stop), let release = events[index...].firstIndex(where: { releaseTypes.contains($0.type) }) {
                        send(events[release])
                        return index
                    }
                } else {
                    usleep(gap)
                }
                if event.type == .keyDown, stop() { return index }
            }
            send(event)
        }
        return events.count
    }
}
