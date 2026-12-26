// get_window_state waits for the window to settle before reading it. An
// agent reads the window right after acting on it, and an app needs a moment
// to show the result: a click that loads a page, a menu that opens, a list
// that fills in. Read too early, the agent sees the old window, decides the
// action failed and does it again.
//
// 1. At least 0.8 s after the last action on the app (guarded() records it).
// 2. Then up to 5 s more while the window says it is loading (Loading.swift:
//    a web area not loaded yet, a busy or unfinished progress indicator) or,
//    within 5 s of an action, while two small screenshots 250 ms apart still
//    differ. Only after an action, since a blinking caret or a video would
//    otherwise hold every read up.
//
// A spinner that never stops would cost every read 5 s, so after one read
// waited the limit out, the next waits at most 1 s unless the agent acted
// since. Klein's Stop ends the wait; the window is read as it is.

import ApplicationServices
import CoreGraphics
import Foundation
import KleinComputerCore

extension Attr {
    static let loaded = "AXLoaded"
    static let maxValue = "AXMaxValue"
}

/// A walk of part of a window's tree (Helper.walk).
struct Walked {
    var nodes: [Node] = []
    var elements: [AXUIElement] = []
    /// It reached max_nodes before the end.
    var truncated = false
    /// Something in it says the window is still loading.
    var loading = false
}

struct Settled {
    /// The window's tree as last read while waiting, for get_window_state to use.
    var walked: Walked?
    var waitedMs = 0
    /// The wait ran out while the window still looked busy.
    var timedOut = false
}

extension Helper {
    static let quietAfterAction: TimeInterval = 0.8
    static let loadingLimit: TimeInterval = 5
    /// The wait after a read that already waited its limit out, with no action since.
    static let stuckLoadingLimit: TimeInterval = 1
    static let settleStep: TimeInterval = 0.25
    /// Screenshots are compared only this soon after an action.
    static let recentAction: TimeInterval = 5

    /// Waits for `target` to settle, and returns the last tree read meanwhile.
    func settled(_ target: Target, maxNodes: Int) -> Settled {
        var out = Settled()
        var waited: TimeInterval = 0
        let lastAction = lastActionAt[target.pid]
        if let lastAction {
            waited += pause(Helper.quietAfterAction - Date().timeIntervalSince(lastAction))
        }
        let previous = snapshots[target.id]
        let actedSince = lastAction.map { action in previous.map { action > $0.at } ?? true } ?? false
        let limit = previous?.settleTimedOut == true && !actedSince ? Helper.stuckLoadingLimit : Helper.loadingLimit
        let deadline = Date().addingTimeInterval(limit)
        let comparesScreens = Permissions.screenRecording
            && lastAction.map { Date().timeIntervalSince($0) < Helper.recentAction } == true
        var print = comparesScreens ? smallFingerprint(target) : nil
        var printedAt = Date()
        while true {
            var busy = false
            if let window = target.window {
                let walked = walk(window, maxNodes: maxNodes, visible: target.info.frame)
                busy = walked.loading
                out.walked = walked
            }
            if comparesScreens {
                waited += pause(Helper.settleStep - Date().timeIntervalSince(printedAt))
                let next = smallFingerprint(target)
                printedAt = Date()
                if next != print { busy = true }
                print = next
            }
            if !busy || cancellation.isCancelled { break }
            if Date() >= deadline {
                out.timedOut = true
                break
            }
            if !comparesScreens { waited += pause(Helper.settleStep) }
        }
        out.waitedMs = Int((waited * 1000).rounded())
        return out
    }

    /// Sleeps up to `seconds`, ending early on Stop. Returns the time slept.
    func pause(_ seconds: TimeInterval) -> TimeInterval {
        guard seconds > 0 else { return 0 }
        let start = Date()
        let end = start.addingTimeInterval(seconds)
        while !cancellation.isCancelled {
            let left = end.timeIntervalSinceNow
            if left <= 0 { break }
            Thread.sleep(forTimeInterval: min(left, 0.05))
        }
        return Date().timeIntervalSince(start)
    }

    /// A hash of a small screenshot of the window, or nil when it cannot be taken.
    func smallFingerprint(_ target: Target) -> UInt64? {
        let small = ShotGeometry(frame: target.info.frame, maxWidth: 320, maxHeight: 200)
        guard let image = try? Capture.window(target.id, width: small.pixelWidth, height: small.pixelHeight) else { return nil }
        return Capture.fingerprint(image)
    }
}
