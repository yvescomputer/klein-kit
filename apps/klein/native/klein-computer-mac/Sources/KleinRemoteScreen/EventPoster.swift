// Posts a viewer's input where the keyboard and mouse's own goes in, so
// password prompts, menus, shortcuts and full-screen apps all see it. This is
// the one part of Klein Computer that uses the user's seat, and only a person
// drives it; the agents' helper (KleinComputerMac) can't reach this module.

import AppKit
import CoreGraphics
import Foundation
import IOKit
import IOKit.hidsystem
import KleinComputerCore

final class EventPoster {
    private let source: CGEventSource?
    /// The lock screen is another app's session: it listens to the hardware's state, not to a private one.
    private let lockedSource: CGEventSource?
    private var lastPoint: CGPoint?
    private var clickNumber: Int64 = 0

    init() {
        source = CGEventSource(stateID: .privateState)
        lockedSource = CGEventSource(stateID: .hidSystemState)
        // The person at the Mac keeps their keyboard and mouse.
        source?.localEventsSuppressionInterval = 0
        lockedSource?.localEventsSuppressionInterval = 0
    }

    func post(_ event: RemoteEvent) {
        if case .capsLock = event { return EventPoster.toggleCapsLock() }
        make(event, locked: MacState.locked)?.post(tap: .cghidEventTap)
    }

    /// The event for `event`, not yet posted.
    func make(_ event: RemoteEvent, locked: Bool = false) -> CGEvent? {
        let source = locked ? lockedSource : source
        switch event {
        case let .mouse(kind, button, x, y, clicks, flags):
            let point = CGPoint(x: x, y: y)
            if kind == .down { clickNumber += 1 }
            let cgButton: CGMouseButton = button == .left ? .left : button == .right ? .right : .center
            guard let made = CGEvent(mouseEventSource: source, mouseType: EventPoster.type(kind, button), mouseCursorPosition: point, mouseButton: cgButton)
            else { return nil }
            made.flags = CGEventFlags(rawValue: flags)
            made.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
            if kind != .move { made.setIntegerValueField(.mouseEventNumber, value: clickNumber) }
            if kind == .move || kind == .drag, let last = lastPoint {
                made.setIntegerValueField(.mouseEventDeltaX, value: Int64((point.x - last.x).rounded()))
                made.setIntegerValueField(.mouseEventDeltaY, value: Int64((point.y - last.y).rounded()))
            }
            lastPoint = point
            return made
        case let .scroll(dx, dy, phase, momentum, flags):
            guard let made = CGEvent(
                scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: Int32(clamping: -dy), wheel2: Int32(clamping: -dx), wheel3: 0
            ) else { return nil }
            made.flags = CGEventFlags(rawValue: flags)
            made.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            made.setIntegerValueField(.scrollWheelEventScrollPhase, value: Int64(phase))
            made.setIntegerValueField(.scrollWheelEventMomentumPhase, value: Int64(momentum))
            return made
        case let .key(code, down, repeated, flags, text):
            guard let made = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { return nil }
            made.flags = CGEventFlags(rawValue: flags | EventPoster.nonCoalesced)
            if repeated { made.setIntegerValueField(.keyboardEventAutorepeat, value: 1) }
            text?.withUnsafeBufferPointer { made.keyboardSetUnicodeString(stringLength: $0.count, unicodeString: $0.baseAddress) }
            return made
        case let .modifier(code, flags):
            guard let made = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true) else { return nil }
            made.type = .flagsChanged
            made.flags = CGEventFlags(rawValue: flags | EventPoster.nonCoalesced)
            return made
        case let .media(key, down, repeated, flags):
            // NX_SUBTYPE_AUX_CONTROL_BUTTONS: the key, then 0xA for down or 0xB for up, then the repeat bit.
            let state = down ? 0xA : 0xB
            let made = NSEvent.otherEvent(
                with: .systemDefined, location: .zero, modifierFlags: NSEvent.ModifierFlags(rawValue: UInt(flags) | UInt(state << 8)),
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: 0, context: nil, subtype: 8,
                data1: key.rawValue << 16 | state << 8 | (repeated ? 1 : 0), data2: -1
            )?.cgEvent
            return made
        case .capsLock: return nil
        }
    }

    /// NX_NONCOALSESCEDMASK, set on every event a real keyboard sends.
    private static let nonCoalesced: UInt64 = 0x100

    private static func type(_ kind: RemoteEvent.Mouse, _ button: RemoteButton) -> CGEventType {
        switch (kind, button) {
        case (.move, _): return .mouseMoved
        case (.drag, .left): return .leftMouseDragged
        case (.drag, .right): return .rightMouseDragged
        case (.drag, .middle): return .otherMouseDragged
        case (.down, .left): return .leftMouseDown
        case (.down, .right): return .rightMouseDown
        case (.down, .middle): return .otherMouseDown
        case (.up, .left): return .leftMouseUp
        case (.up, .right): return .rightMouseUp
        case (.up, .middle): return .otherMouseUp
        }
    }

    /// Caps Lock is a state of the keyboard, not a key press.
    private static func toggleCapsLock() {
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching(kIOHIDSystemClass))
        guard service != 0 else { return }
        defer { IOObjectRelease(service) }
        var connection: io_connect_t = 0
        guard IOServiceOpen(service, mach_task_self_, UInt32(kIOHIDParamConnectType), &connection) == KERN_SUCCESS else { return }
        defer { IOServiceClose(connection) }
        var on = false
        guard IOHIDGetModifierLockState(connection, Int32(kIOHIDCapsLockState), &on) == KERN_SUCCESS else { return }
        IOHIDSetModifierLockState(connection, Int32(kIOHIDCapsLockState), !on)
    }
}
