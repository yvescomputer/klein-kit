// The user's seat as Klein samples it around every action: the frontmost
// app (and, for tests, the pointer and the clipboard's change counter), how
// long the user has been still, and whether they pressed a key or clicked
// during an action.
//
// NSWorkspace only updates frontmostApplication, isActive and isHidden while
// the main run loop runs, so the helper keeps the main thread in its run loop
// (see HelperMain.swift) and reads them there. Activations are also observed as
// they happen, because one that comes and goes between two samples still
// took the user's focus.
//
// The user's input is read as the HID system's "seconds since the last event
// of this type" counters: no event tap, nothing recorded. Events Klein posts
// to a process never pass through the HID system, so they never count.

import AppKit
import CoreGraphics
import Foundation
import KleinComputerCore

/// Runs `body` on the main thread and returns its result.
package func onMain<T>(_ body: () -> T) -> T {
    if Thread.isMainThread { return body() }
    return DispatchQueue.main.sync(execute: body)
}

final class ForegroundMonitor {
    static let shared = ForegroundMonitor()

    private let lock = NSLock()
    private var activations: [(at: Date, pid: pid_t)] = []
    private var observer: NSObjectProtocol?

    /// Starts observing activations. Call on the main thread.
    func start() {
        guard observer == nil else { return }
        observer = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            self?.record(app.processIdentifier)
        }
    }

    private func record(_ pid: pid_t) {
        lock.lock()
        defer { lock.unlock() }
        let now = Date()
        activations.append((now, pid))
        activations.removeAll { now.timeIntervalSince($0.at) > 60 }
    }

    /// The apps that activated since `start`.
    func activations(since start: Date) -> [pid_t] {
        // Let notifications already queued on the main thread arrive first.
        onMain {}
        lock.lock()
        defer { lock.unlock() }
        return activations.filter { $0.at >= start }.map(\.pid)
    }

    func frontmostPid() -> pid_t? {
        onMain { NSWorkspace.shared.frontmostApplication?.processIdentifier }
    }

    func sample() -> ForegroundSample {
        // CG global coordinates, top-left origin: the same space as Klein's event points.
        let cursor = CGEvent(source: nil)?.location ?? .zero
        let (pid, pasteboard) = onMain { () -> (pid_t?, Int) in (NSWorkspace.shared.frontmostApplication?.processIdentifier, NSPasteboard.general.changeCount) }
        return ForegroundSample(frontmostPid: pid, cursorX: Double(cursor.x), cursorY: Double(cursor.y), pasteboardChangeCount: pasteboard)
    }

    /// What counts as the user working: keys, any button, drags and the
    /// wheel. Mouse moves do not: a user reading with a hand on the mouse has paused.
    static let workTypes: [CGEventType] = [
        .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged, .rightMouseDragged,
        .otherMouseDragged, .scrollWheel,
    ]

    /// What blocks giving the focus back: the user pressed a key or clicked,
    /// so whatever is in front may be their choice.
    static let choiceTypes: [CGEventType] = [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown]

    static func secondsSinceLast(_ types: [CGEventType]) -> TimeInterval {
        types.map { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }.min() ?? .infinity
    }

    /// Seconds since the user's last key, click, drag or wheel scroll.
    func idleSeconds() -> TimeInterval {
        Self.secondsSinceLast(Self.workTypes)
    }

    /// Whether the user pressed a key or clicked since `start`.
    func userInput(since start: Date) -> Bool {
        Self.secondsSinceLast(Self.choiceTypes) < Date().timeIntervalSince(start)
    }

    /// Gives the user's focus back to the app Klein's action took it from.
    /// One of two places the helper activates an app: undoing an activation it
    /// caused (the other is focus_window, which the agent asks for).
    func giveFocusBack(to pid: pid_t) -> Bool {
        onMain { () -> Bool in
            guard let app = NSRunningApplication(processIdentifier: pid) else { return false }
            return app.activate() // klein-allow: restore-user-focus
        }
    }
}
