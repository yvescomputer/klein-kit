// The agent cursor: a Klein-blue arrow that shows the user where the agent is
// acting. Klein never moves the user's own pointer, so without it a click in a
// window behind the user's would happen invisibly. Before an action the
// cursor glides to the action's point (or the element's centre), a ring
// ripples out when a click lands, it follows the path of a drag, and it fades
// out after 8 s without actions or when Klein stops.
//
// It is drawn in a transparent, click-through panel that covers exactly the
// target window and is ordered directly above it in the window server's list
// (`order(.above, relativeTo:)`), never to the front: a window the user has
// over the target also covers the cursor, so it never floats over what the
// user is doing. The panel can't become key or main and the helper is never
// activated, so the user's frontmost app and focus stay where they are.
//
// Checked on macOS 27 with a throwaway copy of this panel (not in the repo):
// - a process under `.prohibited` (as the helper runs, see HelperMain.swift)
//   shows it: kCGWindowIsOnscreen 1, alpha 1, layer 0, and a screen capture
//   shows the arrow. The frontmost app did not change and NSApp.isActive
//   stayed false, under `.prohibited` and under `.accessory` alike;
// - ordered above a window that another window covers, the panel sits between
//   the two and the screen shows the covering window, not the cursor;
// - ordered above a window that is not on screen (another Space, a hidden
//   tab), it lands on top of the user's current Space instead. So the cursor
//   only shows above a window that is on screen, and hides otherwise;
// - ScreenCaptureKit's single-window filter (Capture.swift,
//   SCContentFilter(desktopIndependentWindow:)) captures the target alone:
//   the panel above it is not in the agent's screenshot, nor in Klein's live
//   view (single windows too). So sharingType stays at its default; `.none`
//   would only hide the cursor from the user's own screen recordings.
//
// Spaces: the panel uses the default Spaces behaviour (no canJoinAllSpaces,
// no moveToActiveSpace), so it belongs to the Space it was ordered in, which
// is the target's (it is only shown above an on-screen target), and stays
// there with the target when the user switches Spaces. moveToActiveSpace
// would drag the arrow along to whatever Space the user goes to, floating
// over unrelated windows; canJoinAllSpaces would show it on every Space.
// When a later action targets a window on the now-active Space while the
// panel is still on another, it is ordered out first so ordering it in again
// puts it on the active Space.
//
// AppKit and Core Animation only run on the main thread, which the helper
// keeps in its run loop. The worker thread hands work over and waits at most
// half a second for it, so a stuck main thread costs a missing cursor, never
// a stuck action.

import AppKit
import CoreGraphics
import Foundation
import KleinComputerCore
import QuartzCore

final class AgentCursor {
    static let shared = AgentCursor()

    /// Klein blue, #2b66ea.
    static let blue = CGColor(srgbRed: 0x2B / 255.0, green: 0x66 / 255.0, blue: 0xEA / 255.0, alpha: 1)
    private static let fadeIn: TimeInterval = 0.15

    /// Off for good: KLEIN_COMPUTER_NO_CURSOR=1, or running under XCTest.
    private let allowed: Bool
    private let lock = NSLock()
    /// Set by the first action, so a helper that never acts (the view helper) never opens a window.
    private var started = false
    private var switchedOff = false

    // Main thread only.
    private var panel: CursorPanel?
    private var root: CALayer?
    private var arrow: CAShapeLayer?
    /// The CG frame the panel covers.
    private var coveredFrame: Rect?
    /// Where the tip last went, in CG global points; nil after hide().
    private var lastPoint: CGPoint?
    /// Whether the panel is ordered in and not fading out.
    private var showing = false
    /// Bumped by every action and every fade, so a stale idle timer or fade does nothing.
    private var generation = 0

    init(environment: [String: String] = ProcessInfo.processInfo.environment) {
        let underTests = environment["XCTestConfigurationFilePath"] != nil
            || environment["XCTestBundlePath"] != nil
            || NSClassFromString("XCTestCase") != nil
        allowed = environment["KLEIN_COMPUTER_NO_CURSOR"] != "1" && !underTests
    }

    /// Whether the cursor is in use: false under tests, with
    /// KLEIN_COMPUTER_NO_CURSOR=1, and until the first action. Setting it to
    /// false turns the cursor off (and hides it); true lets it start again,
    /// but never overrides the environment or tests.
    var enabled: Bool {
        get {
            lock.lock()
            defer { lock.unlock() }
            return allowed && !switchedOff && started
        }
        set {
            lock.lock()
            switchedOff = !newValue
            lock.unlock()
            if !newValue { hide() }
        }
    }

    /// Marks the first action; false when the cursor may not show.
    private func begin() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard allowed, !switchedOff else { return false }
        started = true
        return true
    }

    // MARK: - API (any thread)

    /// Glide to `point` (global CG coords, top-left origin) above window
    /// `windowId` whose CG frame is `frame`. Blocks the calling (worker)
    /// thread until the glide ends (at most 0.45 s). No-op if disabled.
    func move(to point: CGPoint, windowId: CGWindowID, frame: Rect) {
        guard point.x.isFinite, point.y.isFinite, !frame.isEmpty, begin() else { return }
        // Above a window that isn't on screen (another Space, minimized,
        // hidden) the panel would land on the user's current Space instead.
        guard let target = Windows.info(windowId), target.onScreen else {
            hide()
            return
        }
        let duration = onMain(within: 0.5) { () -> TimeInterval in
            let appearing = self.place(above: windowId, frame: frame, layer: target.layer)
            // Appearing, it fades in where the action lands: wait for that too.
            return max(self.glide(to: point), appearing ? Self.fadeIn : 0)
        } ?? 0
        if duration > 0 { Thread.sleep(forTimeInterval: duration) }
    }

    /// Ripple at the cursor's current point (non-blocking).
    func click() {
        guard enabled else { return }
        DispatchQueue.main.async { self.ripple() }
    }

    /// Move along `points` while "pressed" (for drags), blocking until done:
    /// a glide to the first point, then `duration` seconds (at most 5) along the path.
    func drag(along points: [CGPoint], windowId: CGWindowID, frame: Rect, duration: TimeInterval) {
        guard let first = points.first else { return }
        move(to: first, windowId: windowId, frame: frame)
        guard enabled, points.count > 1 else { return }
        let duration = duration.isFinite ? min(max(duration, 0), 5) : 0
        let followed = onMain(within: 0.5) { self.follow(points, frame: frame, duration: duration) } ?? false
        if followed, duration > 0 { Thread.sleep(forTimeInterval: duration) }
    }

    /// Fade out now (Stop, window closed). The next action starts afresh.
    func hide() {
        DispatchQueue.main.async { self.fadeOut(forget: true) }
    }

    /// Runs `body` on the main thread and waits at most `timeout` for it;
    /// nil when the main thread didn't get to it in time.
    private func onMain<T>(within timeout: TimeInterval, _ body: @escaping () -> T) -> T? {
        if Thread.isMainThread { return body() }
        let box = Box<T>()
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.main.async {
            box.value = body()
            done.signal()
        }
        return done.wait(timeout: .now() + timeout) == .timedOut ? nil : box.value
    }

    // MARK: - Main thread

    /// Covers `frame` and sits directly above window `id`, fading in if it was
    /// hidden; true when it was.
    private func place(above id: CGWindowID, frame: Rect, layer: Int) -> Bool {
        let (panel, root) = ensurePanel()
        // The main display's height flips CG's y-down space into Cocoa's y-up one.
        let primaryHeight = Double(CGDisplayBounds(CGMainDisplayID()).height)
        let cocoa = CursorMath.cocoaFrame(frame, primaryHeight: primaryHeight)
        let rect = NSRect(x: cocoa.x, y: cocoa.y, width: cocoa.width, height: cocoa.height)

        // Left on another Space by an earlier action: order it out so that
        // ordering it in again puts it on the active Space, the target's.
        if panel.isVisible, !panel.isOnActiveSpace { panel.orderOut(nil) }
        panel.level = NSWindow.Level(rawValue: layer)
        if panel.frame != rect { panel.setFrame(rect, display: false) }
        coveredFrame = frame
        let scale = panel.backingScaleFactor
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        root.frame = CGRect(origin: .zero, size: rect.size)
        for sublayer in [root] + (root.sublayers ?? []) { sublayer.contentsScale = scale }
        CATransaction.commit()
        // Every time: the user may have brought other windows up since.
        panel.order(.above, relativeTo: Int(id))

        generation += 1
        let appearing = !showing
        if appearing {
            showing = true
            fade(root, to: 1, duration: Self.fadeIn)
        }
        scheduleIdleFade()
        return appearing
    }

    /// Animates the arrow's tip from its last spot to `point`; returns the glide's length in seconds.
    private func glide(to point: CGPoint) -> TimeInterval {
        guard let arrow, let frame = coveredFrame else { return 0 }
        let to = local(point, in: frame)
        var duration: TimeInterval = 0
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        arrow.removeAnimation(forKey: "glide")
        arrow.removeAnimation(forKey: "drag")
        arrow.position = to
        if let last = lastPoint {
            let from = local(last, in: frame)
            duration = CursorMath.glideDuration(distance: CursorMath.distance((from.x, from.y), (to.x, to.y)))
            if duration > 0 {
                let animation = CABasicAnimation(keyPath: "position")
                animation.fromValue = NSValue(point: from)
                animation.toValue = NSValue(point: to)
                animation.duration = duration
                // Ease-out: quick to leave, gentle to arrive.
                animation.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.3, 1)
                arrow.add(animation, forKey: "glide")
            }
        }
        CATransaction.commit()
        lastPoint = point
        return duration
    }

    /// Animates the tip along `points` (CG global) at a steady speed, the arrow pressed in meanwhile.
    private func follow(_ points: [CGPoint], frame: Rect, duration: TimeInterval) -> Bool {
        guard showing, let arrow, let covered = coveredFrame, covered == frame, let last = points.last else { return false }
        let locals = points.map { local($0, in: frame) }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        arrow.removeAnimation(forKey: "glide")
        arrow.position = locals[locals.count - 1]
        if duration > 0 {
            let path = CAKeyframeAnimation(keyPath: "position")
            path.values = locals.map { NSValue(point: $0) }
            path.keyTimes = CursorMath.keyTimes(along: locals.map { (Double($0.x), Double($0.y)) }).map { NSNumber(value: $0) }
            path.calculationMode = .linear
            path.duration = duration
            arrow.add(path, forKey: "drag")
            let press = CAKeyframeAnimation(keyPath: "transform.scale")
            press.values = [1, 0.86, 0.86, 1]
            press.keyTimes = [0, 0.08, 0.92, 1]
            press.duration = duration
            arrow.add(press, forKey: "press")
        }
        CATransaction.commit()
        lastPoint = last
        generation += 1
        scheduleIdleFade(after: CursorMath.idleFade + duration)
        return true
    }

    /// A ring that grows from 28 to 44 points around the tip and fades, and a quick press of the arrow.
    private func ripple() {
        guard showing, let root, let arrow, let panel else { return }
        let to = CursorMath.rippleDiameters.to
        let from = CursorMath.rippleDiameters.from
        let box = CGRect(x: 0, y: 0, width: to, height: to)
        let ring = CAShapeLayer()
        ring.contentsScale = panel.backingScaleFactor
        ring.bounds = box
        ring.position = arrow.position
        ring.fillColor = nil
        ring.strokeColor = Self.blue
        ring.lineWidth = 2
        let start = CGPath(ellipseIn: box.insetBy(dx: (to - from) / 2, dy: (to - from) / 2), transform: nil)
        let end = CGPath(ellipseIn: box.insetBy(dx: 1, dy: 1), transform: nil)
        ring.path = end
        ring.opacity = 0

        let grow = CABasicAnimation(keyPath: "path")
        grow.fromValue = start
        grow.toValue = end
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.9
        fade.toValue = 0
        let group = CAAnimationGroup()
        group.animations = [grow, fade]
        group.duration = CursorMath.rippleDuration
        group.timingFunction = CAMediaTimingFunction(name: .easeOut)

        let press = CAKeyframeAnimation(keyPath: "transform.scale")
        press.values = [1, 0.86, 1]
        press.keyTimes = [0, 0.4, 1]
        press.duration = 0.18

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        CATransaction.setCompletionBlock { ring.removeFromSuperlayer() }
        root.insertSublayer(ring, below: arrow)
        ring.add(group, forKey: "ripple")
        arrow.add(press, forKey: "press")
        CATransaction.commit()

        generation += 1
        scheduleIdleFade()
    }

    private func scheduleIdleFade(after delay: TimeInterval = CursorMath.idleFade) {
        let current = generation
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self, self.generation == current else { return }
            self.fadeOut(forget: false)
        }
    }

    /// Fades the cursor out and orders the panel out. `forget` also drops its
    /// last spot, so the next action has it appear rather than glide in from there.
    private func fadeOut(forget: Bool) {
        if forget { lastPoint = nil }
        guard showing, let root, let panel else { return }
        showing = false
        generation += 1
        let current = generation
        fade(root, to: 0, duration: 0.25)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
            guard let self, self.generation == current else { return }
            panel.orderOut(nil)
        }
    }

    private func fade(_ layer: CALayer, to opacity: Float, duration: TimeInterval) {
        let current = layer.presentation()?.opacity ?? layer.opacity
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer.removeAnimation(forKey: "fade")
        layer.opacity = opacity
        let animation = CABasicAnimation(keyPath: "opacity")
        animation.fromValue = current
        animation.toValue = opacity
        animation.duration = duration
        layer.add(animation, forKey: "fade")
        CATransaction.commit()
    }

    /// A CG global point in the panel's y-up layer space.
    private func local(_ point: CGPoint, in frame: Rect) -> CGPoint {
        let p = CursorMath.local(x: Double(point.x), y: Double(point.y), in: frame)
        return CGPoint(x: p.x, y: p.y)
    }

    private func ensurePanel() -> (CursorPanel, CALayer) {
        if let panel, let root { return (panel, root) }
        let panel = CursorPanel(
            contentRect: NSRect(x: 0, y: 0, width: 100, height: 100),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: true
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isFloatingPanel = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.isExcludedFromWindowsMenu = true
        panel.tabbingMode = .disallowed
        panel.animationBehavior = .none
        panel.level = .normal
        // The target's Space only (see the header), out of the Cmd-` cycle,
        // and allowed next to a full-screen window.
        panel.collectionBehavior = [.managed, .ignoresCycle, .fullScreenAuxiliary]

        // A layer-hosting view: the layers are ours, y-up, and AppKit leaves them alone.
        let root = CALayer()
        root.opacity = 0
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        view.layer = root
        view.wantsLayer = true
        panel.contentView = view

        let arrow = CAShapeLayer()
        let size = CursorMath.arrowSize
        let path = CGMutablePath()
        let points = CursorMath.arrowPoints().map { CGPoint(x: $0.x, y: $0.y) }
        path.addLines(between: points)
        path.closeSubpath()
        arrow.bounds = CGRect(x: 0, y: 0, width: size.width, height: size.height)
        arrow.anchorPoint = CGPoint(x: CursorMath.tipAnchor.x, y: CursorMath.tipAnchor.y)
        arrow.path = path
        arrow.fillColor = Self.blue
        arrow.strokeColor = .white
        arrow.lineWidth = 1.2
        arrow.lineJoin = .round
        arrow.lineCap = .round
        arrow.shadowColor = .black
        arrow.shadowOpacity = 0.35
        arrow.shadowRadius = 2.5
        arrow.shadowOffset = CGSize(width: 0, height: -1.2)
        arrow.shadowPath = path
        root.addSublayer(arrow)

        self.panel = panel
        self.root = root
        self.arrow = arrow
        return (panel, root)
    }
}

/// Never key, never main: the cursor can't take the user's keyboard or menu bar.
private final class CursorPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}
