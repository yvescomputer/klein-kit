// The Mac itself: locked or not, awake or not, who has the keyboard, and
// locking and waking it.

import ApplicationServices
import Carbon
import CoreGraphics
import Foundation
import IOKit.pwr_mgt
import KleinComputerCore

enum MacState {
    private static var session: [String: Any] { CGSessionCopyCurrentDictionary() as? [String: Any] ?? [:] }

    static var locked: Bool { (session["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue ?? false }

    /// False while another person's session has the screen (fast user switching).
    static var onConsole: Bool { (session[kCGSessionOnConsoleKey as String] as? NSNumber)?.boolValue ?? false }

    /// Most apps turn this on while a password field has the keyboard.
    static var secureInput: Bool { IsSecureEventInputEnabled() }

    private static let systemWide: AXUIElement = {
        let element = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(element, 0.2)
        return element
    }()

    /// The rest say so in Accessibility.
    static var focusIsSecure: Bool {
        var focused: CFTypeRef?
        guard AXUIElementCopyAttributeValue(systemWide, "AXFocusedUIElement" as CFString, &focused) == .success,
              let focused, CFGetTypeID(focused) == AXUIElementGetTypeID()
        else { return false }
        let element = focused as! AXUIElement
        AXUIElementSetMessagingTimeout(element, 0.2)
        var subrole: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, "AXSubrole" as CFString, &subrole) == .success else { return false }
        return subrole as? String == "AXSecureTextField"
    }

    /// What the Lock Screen menu item does. Private, and older than Klein; false when it's gone.
    static func lockScreen() -> Bool {
        typealias Lock = @convention(c) () -> Int32
        guard let login = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_LAZY),
              let symbol = dlsym(login, "SACLockScreenImmediate")
        else { return false }
        return unsafeBitCast(symbol, to: Lock.self)() == 0
    }
}

/// Keeps the displays on during a session, and turns them on.
final class Wakefulness {
    private var hold: IOPMAssertionID = IOPMAssertionID(kIOPMNullAssertionID)
    private var activity: IOPMAssertionID = IOPMAssertionID(kIOPMNullAssertionID)
    private let name = "Klein remote control" as CFString

    func start() {
        guard hold == IOPMAssertionID(kIOPMNullAssertionID) else { return }
        IOPMAssertionCreateWithName(
            kIOPMAssertPreventUserIdleDisplaySleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn), name, &hold
        )
    }

    /// As if someone touched the keyboard.
    func wake() { IOPMAssertionDeclareUserActivity(name, kIOPMUserActiveLocal, &activity) }

    func stop() {
        for id in [hold, activity] where id != IOPMAssertionID(kIOPMNullAssertionID) { IOPMAssertionRelease(id) }
        hold = IOPMAssertionID(kIOPMNullAssertionID)
        activity = IOPMAssertionID(kIOPMNullAssertionID)
    }
}
