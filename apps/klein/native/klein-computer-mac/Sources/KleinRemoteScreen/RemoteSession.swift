// One person's session with this Mac's screen: takes ScreenHost's messages,
// and runs the picture, the input and the Mac's own state around them.
//
// - `input` does everything a person does, in order, one thing at a time:
//   typing a long text or waiting for an unlock holds up only what comes after.
// - `control` looks after the picture and the Mac's state.
// - VideoPipeline and RecordWriter have a queue each, and the pointer and the
//   keyboard layouts live on the main thread.

import ApplicationServices
import CoreGraphics
import Foundation
import KleinComputerCore
import KleinComputerMac

/// The Mac a session acts on; tests use one that only takes notes.
protocol RemoteMac: AnyObject {
    func displays() -> [MacDisplay]
    var locked: Bool { get }
    var asleep: Bool { get }
    /// A password field has the keyboard. `ask`: also asks the app that has it, which takes longer.
    func secure(ask: Bool) -> Bool
    var onConsole: Bool { get }
    var accessibility: Bool { get }
    func post(_ event: RemoteEvent)
    /// Seconds since a key press last reached the system.
    var sinceKeyPress: Double { get }
    func holdAwake()
    func wake()
    func letSleep()
    func lock()
    func layout(forText: Bool) -> RemoteLayout
    var changedInputSource: Bool { get }
    func restoreInputSource()
}

final class RealMac: RemoteMac {
    private let poster = EventPoster()
    private let wakefulness = Wakefulness()
    private let layouts = TypingLayout()

    func displays() -> [MacDisplay] { MacDisplays.all() }
    var locked: Bool { MacState.locked }
    var asleep: Bool { CGDisplayIsAsleep(CGMainDisplayID()) != 0 }
    func secure(ask: Bool) -> Bool { MacState.secureInput || ask && MacState.focusIsSecure }
    var onConsole: Bool { MacState.onConsole }
    var accessibility: Bool { Permissions.accessibility }
    func post(_ event: RemoteEvent) { poster.post(event) }
    var sinceKeyPress: Double { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .keyDown) }
    func holdAwake() { wakefulness.start() }
    func wake() { wakefulness.wake() }
    func letSleep() { wakefulness.stop() }
    func lock() { ScreenLock.lock(poster: poster) }
    func layout(forText: Bool) -> RemoteLayout { forText ? layouts.forText() : layouts.current() }
    var changedInputSource: Bool { layouts.needsRestore }
    func restoreInputSource() { layouts.restore() }
}

final class RemoteSession {
    static let off = "The screen is off."
    static let lockScreenHidden = "The lock screen can't be shown here. You can still unlock the Mac."
    static let elsewhere = "Someone else is using this Mac's screen."
    static let starting = "Getting the picture back…"
    static let gone = "This Mac's screen can't be shown right now. Try again in a moment."
    static let stoppedThere = "Someone at the Mac stopped sharing its screen."
    static let notAllowed = "Screen Recording was turned off for Klein Computer on that Mac."
    static let cannotType = "Allow Accessibility for Klein Computer on that Mac to type there."
    static let interrupted = "The session ended before everything was typed."

    private let mac: RemoteMac
    private let source: FrameSource
    private let send: (JSON) -> Void
    /// The session is over: nil for an ordinary end, else what to say in `fatal`.
    private let ended: (String?) -> Void
    private let releaseGuard: ReleaseGuard?
    private let viewOnly: Bool
    private let nested: Bool
    /// It was locked when this session began.
    private let beganLocked: Bool
    private let video: VideoPipeline
    let pointer: PointerWatch

    private let inputQueue = DispatchQueue(label: "klein.remote.input", qos: .userInteractive)
    private let control = DispatchQueue(label: "klein.remote.control", qos: .userInitiated)
    private let shared: Shared

    // On `inputQueue`.
    private let input: RemoteInput
    private var repeatTimer: DispatchSourceTimer?
    private var lastActivity = -Double.infinity
    private var restoreInputSource: DispatchWorkItem?
    private var unlockCutShort = false
    /// When something was last typed or clicked at the lock screen. It may be a password still being checked.
    private var touchedLockAt = -Double.infinity
    /// This session may have unlocked the Mac, or the one before it: it's locked again at the end.
    private var owesLock: Bool

    // On `control`.
    private var displays: [MacDisplay] = []
    private var wanted: String?
    private var view = (width: 1920, height: 1080)
    private var fps = 60
    private var target: CaptureTarget?
    private var retries = RemoteRetries()
    private var restart: DispatchWorkItem?
    /// A picture should have come by then.
    private var pictureDue: Double?
    private var stalledMessage: String?
    private var ticker: DispatchSourceTimer?
    private var ticks = 0
    /// `secure` came from asking the app, so it holds until the next time it's asked.
    private var focusWasSecure = false

    /// What several queues look at.
    private final class Shared {
        private let lock = NSLock()
        private var display_: RemoteDisplayInfo?
        private var state_: RemoteState
        private var over_ = false

        init(state: RemoteState) { state_ = state }

        private func locked<T>(_ body: () -> T) -> T {
            lock.lock()
            defer { lock.unlock() }
            return body()
        }

        var display: RemoteDisplayInfo? {
            get { locked { display_ } }
            set { locked { display_ = newValue } }
        }
        var state: RemoteState {
            get { locked { state_ } }
            set { locked { state_ = newValue } }
        }
        var over: Bool {
            get { locked { over_ } }
            set { locked { over_ = newValue } }
        }
    }

    init(
        mac: RemoteMac, source: FrameSource, makeEncoder: @escaping VideoPipeline.MakeEncoder, releaseGuard: ReleaseGuard?,
        display: String?, viewOnly: Bool, nested: Bool, relock: Bool = false, send: @escaping (JSON) -> Void, sendFrame: @escaping (Data) -> Void,
        ended: @escaping (String?) -> Void
    ) {
        self.mac = mac
        self.source = source
        self.send = send
        self.ended = ended
        self.releaseGuard = releaseGuard
        self.viewOnly = viewOnly
        self.nested = nested
        wanted = display
        let state = RemoteState(locked: mac.locked, secure: mac.secure(ask: false), asleep: mac.asleep)
        beganLocked = state.locked && !viewOnly && !nested
        owesLock = relock && !viewOnly && !nested
        let shared = Shared(state: state)
        // Input that comes right after `start` already needs to know where.
        displays = mac.displays()
        shared.display = RemoteDisplayInfo.choose(display, from: displays.map(\.info))
        self.shared = shared
        input = RemoteInput(post: { mac.post($0) }, changed: { releaseGuard?.update(held: $0) })
        video = VideoPipeline(makeEncoder: makeEncoder, send: sendFrame, failed: { ended(RemoteSession.gone) })
        pointer = PointerWatch(display: { shared.display?.frame }, send: send)
    }

    // MARK: - Beginning and end

    func start() {
        source.onFrame = { [weak self] picture, time, changed in
            guard let self, !self.shared.over else { return }
            self.video.add(picture, time: time, changed: changed)
            self.control.async { self.pictureCame() }
        }
        source.onEnd = { [weak self] end in self?.control.async { self?.captureEnded(end) } }
        inputQueue.async { [self] in
            if owesLock {
                // The session before may have typed the password just now.
                if mac.locked { touchedLockAt = hostTime() }
                releaseGuard?.update(relock: true)
            }
            releaseGuard?.waitUntilReady()
        }
        control.async { [self] in
            mac.holdAwake()
            // Someone opened the screen to use it. A viewer who only looks changes nothing.
            if shared.state.asleep, !viewOnly, !nested { mac.wake() }
            readDisplays(first: true)
            send(RemoteMessage.state(shared.state))
            capture()
            let ticker = DispatchSource.makeTimerSource(queue: control)
            ticker.schedule(deadline: .now() + 0.25, repeating: 0.25, leeway: .milliseconds(30))
            ticker.setEventHandler { [weak self] in self?.tick() }
            ticker.resume()
            self.ticker = ticker
        }
    }

    /// Lets go of everything and puts the Mac back as it was. Returns when that's done.
    /// `relock` false: another session takes over, that debt included.
    func finish(relock: Bool = true) {
        guard !shared.over else { return }
        shared.over = true
        source.stop()
        inputQueue.sync {
            repeatTimer?.cancel()
            input.releaseAll()
            if mac.changedInputSource {
                // Whatever was typed last must still meet the plain layout.
                usleep(150_000)
                mac.restoreInputSource()
            }
            if relock, owesLock, !mac.locked { mac.lock() }
            // Done, unless a password is still being checked or it didn't lock: that's for the guard to see through.
            let checking = unlockCutShort || hostTime() - touchedLockAt < 6
            if !relock || mac.locked && !checking { releaseGuard?.update(relock: false) }
        }
        control.sync { ticker?.cancel(); restart?.cancel() }
        mac.letSleep()
    }

    // MARK: - Messages

    func handle(_ command: RemoteCommand) {
        guard !shared.over, !viewOnly || command.onlyLooks else { return }
        switch command {
        case .start, .stop: break
        case let .credit(n): video.credit(n)
        case let .bitrate(kbps): video.bitrate(kbps: kbps)
        case .refresh: video.refresh()
        case let .view(width, height, fps):
            control.async { [self] in
                view = (width, height)
                self.fps = min(60, max(5, fps ?? 60))
                capture()
            }
        case let .display(id):
            control.async { [self] in
                wanted = id
                readDisplays(first: true)
                capture()
            }
        case .release: inputQueue.async { self.input.releaseAll(); self.scheduleRepeat() }
        case .wake: inputQueue.async { if !self.nested { self.mac.wake() } }
        case let .text(id, text, enter):
            inputQueue.async { self.send(RemoteMessage.answer("typed", id: id, self.type(text, enter: enter))) }
        case let .unlock(id, password):
            inputQueue.async { self.send(RemoteMessage.answer("unlocked", id: id, self.unlock(password))) }
        case .lock: inputQueue.async { if !self.nested { self.mac.lock() } }
        case .move, .button, .scroll, .key: inputQueue.async { self.act(command) }
        }
    }

    // MARK: - Input

    /// Before anything that could unlock the Mac. If nothing did, whoever unlocks it is there, and it stays theirs.
    private func mayUnlock() {
        guard beganLocked || owesLock, mac.locked else { return }
        touchedLockAt = hostTime()
        guard !owesLock else { return }
        owesLock = true
        releaseGuard?.update(relock: true)
    }

    private func act(_ command: RemoteCommand) {
        guard !shared.over, let display = shared.display else { return }
        stayAwake()
        if case .move = command {} else { mayUnlock() }
        switch command {
        case let .move(x, y):
            let point = display.point(x: x, y: y)
            pointer.moved(x: point.x, y: point.y)
            input.move(x: point.x, y: point.y)
        case let .button(button, down, x, y, clicks):
            let point = display.point(x: x, y: y)
            pointer.moved(x: point.x, y: point.y)
            input.button(button, down: down, x: point.x, y: point.y, clicks: clicks)
        case let .scroll(dx, dy, phase): input.scroll(dx: dx, dy: dy, phase: phase)
        case let .key(code, down):
            input.key(code, down: down, layout: { self.mac.layout(forText: false) }, now: hostTime())
            scheduleRepeat()
        default: break
        }
    }

    private func scheduleRepeat() {
        repeatTimer?.cancel()
        repeatTimer = nil
        guard let due = input.nextRepeat else { return }
        let timer = DispatchSource.makeTimerSource(queue: inputQueue)
        timer.schedule(deadline: .now() + max(0, due - hostTime()), leeway: .milliseconds(1))
        timer.setEventHandler { [weak self] in
            guard let self, !self.shared.over else { return }
            self.input.repeatKey(now: hostTime())
            self.scheduleRepeat()
        }
        timer.resume()
        repeatTimer = timer
    }

    /// Input here counts as someone at the keyboard, which synthetic events alone don't when the display is off.
    private func stayAwake() {
        guard !nested else { return }
        let now = hostTime()
        guard now - lastActivity > (shared.state.asleep ? 1 : 20) else { return }
        lastActivity = now
        mac.wake()
    }

    private func type(_ text: String, enter: Bool) -> RemoteOutcome {
        guard !shared.over else { return .failed(RemoteSession.interrupted) }
        guard mac.accessibility else { return .failed(RemoteSession.cannotType) }
        stayAwake()
        mayUnlock()
        restoreInputSource?.cancel()
        let layout = mac.layout(forText: true)
        // Some apps lose presses that come faster than anyone types; a long paste goes a little quicker.
        let gap: useconds_t = text.utf16.count > 200 ? 1_500 : 4_000
        let typed = input.type(text, layout: layout) {
            usleep(gap)
            return !self.shared.over
        }
        if typed, enter { input.tap(0x24) }
        if mac.changedInputSource {
            // Not between two letters, and not before the app has read the last one.
            let restore = DispatchWorkItem { [weak self] in self?.mac.restoreInputSource() }
            restoreInputSource = restore
            inputQueue.asyncAfter(deadline: .now() + 1, execute: restore)
        }
        return typed ? .done : .failed(RemoteSession.interrupted)
    }

    private func unlock(_ password: String) -> RemoteOutcome {
        guard !nested, !shared.over else { return .failed(RemoteUnlock.ended) }
        guard mac.accessibility else { return .failed(RemoteSession.cannotType) }
        mayUnlock()
        input.releaseAll()
        scheduleRepeat()
        let outcome = RemoteUnlock.run(password: password, screen: Lock(session: self))
        if !outcome.ok, shared.over { unlockCutShort = true }
        return outcome
    }

    private final class Lock: RemoteLockScreen {
        let session: RemoteSession
        var typedAt = 0.0

        init(session: RemoteSession) { self.session = session }

        var locked: Bool { session.mac.locked }
        var asleep: Bool { session.mac.asleep }
        func wake() { session.mac.wake() }
        func wait(_ seconds: Double) -> Bool {
            usleep(useconds_t(seconds * 1_000_000))
            return !session.shared.over
        }
        func clearField() {
            session.input.tap(0x00, modifiers: .command)
            session.input.tap(0x33)
        }
        func type(_ text: String) -> Bool {
            typedAt = hostTime()
            return session.input.type(text, layout: session.mac.layout(forText: false)) {
                usleep(8_000)
                return !self.session.shared.over
            }
        }
        func pressReturn() { session.input.tap(0x24) }
        var inputArrived: Bool {
            // Posting is quick, not instant.
            usleep(50_000)
            return session.mac.sinceKeyPress < hostTime() - typedAt + 0.1
        }
    }

    // MARK: - The picture

    private func readDisplays(first: Bool) {
        let found = mac.displays()
        // Between two arrangements there may be none for a moment.
        guard !found.isEmpty, let chosen = RemoteDisplayInfo.choose(wanted, from: found.map(\.info)) else { return }
        guard first || found != displays || chosen != shared.display else { return }
        let other = chosen != shared.display
        displays = found
        shared.display = chosen
        if other {
            pointer.forget()
            // A drag would jump to the other display.
            if !viewOnly { inputQueue.async { self.input.releaseAll(); self.scheduleRepeat() } }
        }
        send(RemoteMessage.displays(found.map(\.info), current: chosen.id))
        if !first { capture() }
    }

    /// Makes the capture match the display and the viewer.
    private func capture(anew: Bool = false) {
        guard !shared.over, let info = shared.display, let display = displays.first(where: { $0.info.id == info.id }) else { return }
        let size = RemoteSize.fit(display: info, view: view)
        let target = CaptureTarget(display: display.id, width: size.width, height: size.height, fps: fps)
        guard anew || target != self.target else { return }
        if self.target?.display != target.display { video.reset() }
        video.expect(width: size.width, height: size.height, fps: fps)
        self.target = target
        restart?.cancel()
        restart = nil
        pictureDue = hostTime() + 3
        if anew { source.stop() }
        source.start(target)
    }

    private func pictureCame() {
        pictureDue = nil
        retries.worked()
        if !shared.state.asleep { say(stalled: nil) }
    }

    private func captureEnded(_ end: CaptureEnd) {
        guard !shared.over else { return }
        switch end {
        case .stopped where !shared.state.locked: return ended(RemoteSession.stoppedThere)
        case .notAllowed where !shared.state.locked: return ended(RemoteSession.notAllowed)
        default: tryAgain()
        }
    }

    /// Nothing to show: says why, and tries again when that could help.
    private func tryAgain() {
        pictureDue = nil
        guard restart == nil else { return }
        let state = shared.state
        let delay: Double
        if state.asleep || state.locked || !mac.onConsole {
            // Not a failure: macOS shows nothing now. `tick` restarts it when that changes.
            say(stalled: !mac.onConsole ? RemoteSession.elsewhere : state.asleep ? RemoteSession.off : RemoteSession.lockScreenHidden)
            delay = 3
        } else {
            guard let next = retries.next() else { return ended(RemoteSession.gone) }
            if next > 0.5 { say(stalled: RemoteSession.starting) }
            delay = next
        }
        let again = DispatchWorkItem { [weak self] in
            self?.restart = nil
            self?.capture(anew: true)
        }
        restart = again
        control.asyncAfter(deadline: .now() + delay, execute: again)
    }

    private func say(stalled message: String?) {
        guard message != stalledMessage else { return }
        stalledMessage = message
        send(RemoteMessage.stalled(message))
    }

    // MARK: - The Mac's state

    private func tick() {
        guard !shared.over else { return }
        ticks += 1
        let old = shared.state
        // Once a second is enough to bother the app in front with.
        let ask = ticks % 4 == 1
        let secure = mac.secure(ask: ask)
        let new = RemoteState(locked: mac.locked, secure: ask ? secure : secure || old.secure && focusWasSecure, asleep: mac.asleep)
        if ask { focusWasSecure = secure && !mac.secure(ask: false) }
        if new != old {
            shared.state = new
            send(RemoteMessage.state(new))
            if new.asleep, !old.asleep { say(stalled: RemoteSession.off) }
            // The picture may have ended quietly with the old state, or show it still.
            if old.asleep != new.asleep || old.locked != new.locked, !new.asleep { capture(anew: true) }
        }
        if ticks % 4 == 0 { readDisplays(first: false) }
        if let due = pictureDue, hostTime() > due { tryAgain() }
    }
}
