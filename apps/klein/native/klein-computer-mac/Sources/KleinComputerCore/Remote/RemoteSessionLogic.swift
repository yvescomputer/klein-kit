// The decisions around a session that need no Mac: when the pointer moved by
// itself, and how to get past the lock screen.

import Foundation

/// Tells the viewer where the pointer is when something other than the viewer moved it.
public struct RemotePointer {
    /// Posted moves take a moment to show in the pointer's position.
    static let settling = 0.15

    private var own: (x: Double, y: Double, at: Double)?
    private var last: (x: Double, y: Double, visible: Bool, image: String?)?

    public init() {}

    /// The viewer put it here, in global points.
    public mutating func moved(x: Double, y: Double, now: Double) { own = (x, y, now) }

    /// The `cursor` message to send for a pointer at x, y in global points, or nil.
    public mutating func look(x: Double, y: Double, image: String?, display: Rect, now: Double) -> JSON? {
        func near(_ a: Double, _ b: Double) -> Bool { abs(a - b) < 1.5 }
        let visible = display.contains(x: x, y: y)
        let sameLook = last.map { $0.visible == visible && $0.image == image } ?? false
        if sameLook {
            if let own, now - own.at < RemotePointer.settling { return nil }
            if let own, near(own.x, x), near(own.y, y) {
                // Where the viewer put it. Forgetting the older report means moving back there is news again.
                last = (x, y, visible, image)
                return nil
            }
            if let last, near(last.x, x), near(last.y, y) { return nil }
        }
        // With a new image, say where the viewer thinks it is: it knows better for now.
        var (x, y) = (x, y)
        if let own, now - own.at < RemotePointer.settling { (x, y) = (own.x, own.y) } else { own = nil }
        last = (x, y, visible, image)
        func unit(_ value: Double) -> Double { min(1, max(0, value)) }
        return RemoteMessage.cursor(
            x: unit((x - display.x) / max(1, display.width)), y: unit((y - display.y) / max(1, display.height)), visible: visible, image: image
        )
    }

    /// A new viewer, or another display: the next look is news.
    public mutating func forget() { last = nil }
}

extension RemoteDisplayInfo {
    /// The global point at a fraction of the display, just inside its far edges, so that hot corners
    /// and a hidden Dock are reached but never the display next to it.
    public func point(x: Double, y: Double) -> (x: Double, y: Double) {
        let edge = 1 / max(1, scale)
        return (frame.x + min(x * frame.width, frame.width - edge), frame.y + min(y * frame.height, frame.height - edge))
    }
}

/// What unlocking needs of the Mac.
public protocol RemoteLockScreen: AnyObject {
    var locked: Bool { get }
    var asleep: Bool { get }
    func wake()
    /// False: the session is ending, stop.
    func wait(_ seconds: Double) -> Bool
    /// Empties the password field, which also brings it up behind the clock.
    func clearField()
    func type(_ text: String) -> Bool
    func pressReturn()
    /// Whether macOS let the last presses through to the system.
    var inputArrived: Bool { get }
}

public enum RemoteUnlock {
    public static let refused =
        "This Mac doesn't let Klein type at its lock screen. Use Screen Sharing to unlock it."
    public static let wrong =
        "The Mac stayed locked. Check the password and try again. If it's right, this Mac may not accept typing from Klein at its lock screen: use Screen Sharing to unlock it."
    public static let ended = "The session ended before the Mac was unlocked."

    /// How long macOS may take to check a password.
    static let patience = 6.0

    public static func run(password: String, screen: RemoteLockScreen) -> RemoteOutcome {
        screen.wake()
        guard screen.locked else { return .done }
        let slept = screen.asleep
        var waited = 0.0
        while screen.asleep, waited < 4 {
            guard screen.wait(0.1) else { return .failed(ended) }
            waited += 0.1
        }
        // The password field takes a moment to come up, longer out of sleep. Nothing says when it's there.
        guard screen.wait(slept ? 1.2 : 0.4) else { return .failed(ended) }
        // Touch ID or a watch may have been quicker, and then this would type a password into some app.
        guard screen.locked else { return .done }
        screen.clearField()
        guard screen.wait(0.25) else { return .failed(ended) }
        guard screen.locked else { return .done }
        guard screen.type(password) else { return .failed(ended) }
        let arrived = screen.inputArrived
        screen.pressReturn()
        waited = 0
        while waited < patience {
            if !screen.locked { return .done }
            guard screen.wait(0.1) else { return screen.locked ? .failed(ended) : .done }
            waited += 0.1
        }
        return screen.locked ? .failed(arrived ? wrong : refused) : .done
    }
}
