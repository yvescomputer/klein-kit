// What a viewer's messages do to the keyboard and pointer, as a list of
// events someone else posts. It remembers everything held down, so that all of
// it can be let go of, and repeats a held key, which macOS doesn't do for
// synthetic ones.

import Foundation

public enum RemoteEvent: Equatable {
    public enum Mouse { case move, drag, down, up }

    /// Global points. `button` is the one a drag is named after.
    case mouse(Mouse, RemoteButton, x: Double, y: Double, clicks: Int, flags: UInt64)
    /// Whole points, positive down and right. Phases are CGScrollPhase's and CGMomentumScrollPhase's.
    case scroll(dx: Int, dy: Int, phase: Int, momentum: Int, flags: UInt64)
    /// `text` overrides what the key types; nil leaves that to macOS.
    case key(UInt16, down: Bool, repeated: Bool, flags: UInt64, text: [UInt16]?)
    /// flagsChanged: `flags` as they are after it.
    case modifier(UInt16, flags: UInt64)
    case media(RemoteMediaKey, down: Bool, repeated: Bool, flags: UInt64)
    /// Turns Caps Lock on or off.
    case capsLock
}

public final class RemoteInput {
    /// Seconds.
    public static let repeatDelay = 0.4
    public static let repeatInterval = 0.035

    private enum Held: Equatable {
        case key(UInt16, flags: UInt64)
        case media(RemoteMediaKey)
        case nothing
    }

    private let post: (RemoteEvent) -> Void
    /// Tells the guard process what would have to be let go of (RemoteHeld).
    private let changed: (RemoteHeld) -> Void

    private var keys: [String: Held] = [:]
    private var modifiers: [RemoteModifier] = []
    /// Shift and Option pressed to type a character.
    private var typingModifiers: [RemoteModifier] = []
    private var buttons: [RemoteButton: Int] = [:]
    private var repeating: (code: String, at: Double)?
    private var scroll = RemoteScroll()

    public private(set) var x = 0.0
    public private(set) var y = 0.0

    public init(post: @escaping (RemoteEvent) -> Void, changed: @escaping (RemoteHeld) -> Void = { _ in }) {
        self.post = post
        self.changed = changed
    }

    private var flags: UInt64 { (modifiers + typingModifiers).reduce(0) { $0 | $1.flags } }
    private var heldModifiers: Modifiers { modifiers.reduce(into: []) { $0.insert($1.flag) } }

    public var held: RemoteHeld {
        RemoteHeld(
            keys: keys.values.compactMap { if case let .key(code, _) = $0 { return code } else { return nil } }.sorted(),
            modifiers: (modifiers + typingModifiers).map(\.rawValue).sorted(),
            buttons: RemoteButton.allCases.filter { buttons[$0] != nil }
        )
    }

    // MARK: - Pointer

    public func move(x: Double, y: Double) {
        self.x = x
        self.y = y
        if let button = RemoteButton.allCases.first(where: { buttons[$0] != nil }) {
            post(.mouse(.drag, button, x: x, y: y, clicks: buttons[button] ?? 1, flags: flags))
        } else {
            post(.mouse(.move, .left, x: x, y: y, clicks: 0, flags: flags))
        }
    }

    public func button(_ button: RemoteButton, down: Bool, x: Double, y: Double, clicks: Int) {
        guard down != (buttons[button] != nil) else { return }
        // Apps look at where the pointer is before they look at the click.
        if x != self.x || y != self.y || down { move(x: x, y: y) }
        if down {
            buttons[button] = clicks
            changed(held)
            post(.mouse(.down, button, x: x, y: y, clicks: clicks, flags: flags))
        } else {
            let clicks = buttons.removeValue(forKey: button) ?? clicks
            post(.mouse(.up, button, x: x, y: y, clicks: clicks, flags: flags))
            changed(held)
        }
    }

    public func scroll(dx: Double, dy: Double, phase: RemoteScrollPhase?) {
        for step in scroll.add(dx: dx, dy: dy, phase: phase) {
            post(.scroll(dx: step.dx, dy: step.dy, phase: step.phase, momentum: step.momentum, flags: flags))
        }
    }

    // MARK: - Keys

    public func key(_ code: String, down: Bool, layout: () -> RemoteLayout, now: Double) {
        guard let key = RemoteKey(code: code) else { return }
        if case let .modifier(modifier) = key {
            guard down != modifiers.contains(modifier) else { return }
            if down { modifiers.append(modifier) } else { modifiers.removeAll { $0 == modifier } }
            if down { changed(held) }
            post(.modifier(modifier.rawValue, flags: flags))
            if !down { changed(held) }
            return
        }
        guard down else { return keyUp(code) }
        guard keys[code] == nil else { return }
        switch key {
        case .modifier: return
        case .capsLock:
            keys[code] = .nothing
            post(.capsLock)
            return
        case let .media(media): keys[code] = .media(media)
        case let .fixed(keyCode, own): keys[code] = .key(keyCode, flags: own)
        case let .character(character, position):
            let stroke = layout().stroke(for: character, position: position, held: heldModifiers)
            keys[code] = .key(stroke.keyCode, flags: stroke.flags)
        }
        changed(held)
        press(code, repeated: false)
        repeating = (code, now + RemoteInput.repeatDelay)
    }

    private func press(_ code: String, repeated: Bool) {
        switch keys[code] {
        case let .key(keyCode, own): post(.key(keyCode, down: true, repeated: repeated, flags: flags | own, text: nil))
        case let .media(media): post(.media(media, down: true, repeated: repeated, flags: flags))
        case .nothing, nil: break
        }
    }

    private func keyUp(_ code: String) {
        guard let held = keys.removeValue(forKey: code) else { return }
        if repeating?.code == code { repeating = nil }
        switch held {
        case let .key(keyCode, own): post(.key(keyCode, down: false, repeated: false, flags: flags | own, text: nil))
        case let .media(media): post(.media(media, down: false, repeated: false, flags: flags))
        case .nothing: return
        }
        changed(self.held)
    }

    /// When `repeatKey` is next due.
    public var nextRepeat: Double? { repeating?.at }

    public func repeatKey(now: Double) {
        guard let due = repeating, now >= due.at else { return }
        press(due.code, repeated: true)
        // From now, not from when it was due: a late one is never made up for.
        repeating = (due.code, now + RemoteInput.repeatInterval)
    }

    // MARK: - Text

    /// Types `text` as is, whatever is held. `pause` spaces the presses; returning false stops the typing there.
    public func type(_ text: String, layout: RemoteLayout, pause: () -> Bool) -> Bool {
        defer { hold([]) }
        for press in RemoteTyping.plan(text, layout: layout) {
            hold(press.stroke.modifiers)
            let flags = typingModifiers.reduce(0) { $0 | $1.flags }
            let text = press.text.isEmpty ? nil : press.text
            post(.key(press.stroke.keyCode, down: true, repeated: false, flags: flags, text: text))
            post(.key(press.stroke.keyCode, down: false, repeated: false, flags: flags, text: text))
            guard pause() else { return false }
        }
        return true
    }

    /// Presses and lets go of Shift and Option the way fingers do, keeping them down between characters that share them.
    private func hold(_ wanted: Modifiers) {
        for modifier in typingModifiers where !wanted.contains(modifier.flag) {
            typingModifiers.removeAll { $0 == modifier }
            post(.modifier(modifier.rawValue, flags: flags))
            changed(held)
        }
        for modifier in [RemoteModifier.leftShift, .leftOption] where wanted.contains(modifier.flag) && !typingModifiers.contains(modifier) {
            typingModifiers.append(modifier)
            changed(held)
            post(.modifier(modifier.rawValue, flags: flags))
        }
    }

    /// One press and release, with modifiers on the event alone.
    public func tap(_ keyCode: UInt16, modifiers: Modifiers = []) {
        post(.key(keyCode, down: true, repeated: false, flags: modifiers.rawValue, text: nil))
        post(.key(keyCode, down: false, repeated: false, flags: modifiers.rawValue, text: nil))
    }

    // MARK: - Letting go

    public func releaseAll() {
        repeating = nil
        for code in keys.keys.sorted() { keyUp(code) }
        for button in RemoteButton.allCases where buttons[button] != nil {
            self.button(button, down: false, x: x, y: y, clicks: 1)
        }
        hold([])
        for modifier in modifiers.reversed() {
            modifiers.removeAll { $0 == modifier }
            post(.modifier(modifier.rawValue, flags: flags))
        }
        for step in scroll.stop() { post(.scroll(dx: 0, dy: 0, phase: step.phase, momentum: step.momentum, flags: flags)) }
        changed(held)
    }
}

/// Turns a viewer's scrolling into what a trackpad sends: whole points, a
/// gesture that begins and ends, then momentum that begins and ends.
public struct RemoteScroll {
    public struct Step: Equatable {
        public let dx: Int
        public let dy: Int
        public let phase: Int
        public let momentum: Int
    }

    private enum Moving { case still, fingers, gliding }
    private var moving = Moving.still
    private var restX = 0.0
    private var restY = 0.0

    public init() {}

    public mutating func add(dx: Double, dy: Double, phase: RemoteScrollPhase?) -> [Step] {
        guard let phase else {
            // A wheel: no gesture around it.
            let steps = stop()
            let (x, y) = whole(dx, dy)
            return steps + (x == 0 && y == 0 ? [] : [Step(dx: x, dy: y, phase: 0, momentum: 0)])
        }
        switch phase {
        case .begin, .change:
            var steps: [Step] = []
            if phase == .begin || moving != .fingers {
                steps = stop()
                moving = .fingers
                let (x, y) = whole(dx, dy)
                return steps + [Step(dx: x, dy: y, phase: 1, momentum: 0)]
            }
            let (x, y) = whole(dx, dy)
            if x != 0 || y != 0 { steps.append(Step(dx: x, dy: y, phase: 2, momentum: 0)) }
            return steps
        case .end:
            guard moving == .fingers else { return [] }
            var steps: [Step] = []
            let (x, y) = whole(dx, dy)
            if x != 0 || y != 0 { steps.append(Step(dx: x, dy: y, phase: 2, momentum: 0)) }
            // The fraction left over carries into the momentum.
            moving = .still
            return steps + [Step(dx: 0, dy: 0, phase: 4, momentum: 0)]
        case .momentum:
            var steps: [Step] = []
            if moving == .fingers { steps = stop() }
            let (x, y) = whole(dx, dy)
            if moving == .still {
                moving = .gliding
                return steps + [Step(dx: x, dy: y, phase: 0, momentum: 1)]
            }
            if x != 0 || y != 0 { steps.append(Step(dx: x, dy: y, phase: 0, momentum: 2)) }
            return steps
        case .momentumEnd:
            guard moving == .gliding else { return [] }
            return stop()
        }
    }

    /// Ends whatever is under way.
    public mutating func stop() -> [Step] {
        defer {
            moving = .still
            restX = 0
            restY = 0
        }
        switch moving {
        case .still: return []
        case .fingers: return [Step(dx: 0, dy: 0, phase: 4, momentum: 0)]
        case .gliding: return [Step(dx: 0, dy: 0, phase: 0, momentum: 3)]
        }
    }

    private mutating func whole(_ dx: Double, _ dy: Double) -> (Int, Int) {
        restX += dx
        restY += dy
        let x = restX.rounded(.towardZero)
        let y = restY.rounded(.towardZero)
        restX -= x
        restY -= y
        return (Int(x), Int(y))
    }
}

/// Everything held down, for the process that lets go of it should this one be killed.
public struct RemoteHeld: Equatable {
    public var keys: [UInt16]
    public var modifiers: [UInt16]
    public var buttons: [RemoteButton]
    /// The Mac was locked when the session began and isn't now.
    public var relock = false

    public init(keys: [UInt16] = [], modifiers: [UInt16] = [], buttons: [RemoteButton] = [], relock: Bool = false) {
        self.keys = keys
        self.modifiers = modifiers
        self.buttons = buttons
        self.relock = relock
    }

    public var line: String {
        let fields: JSON = [
            "keys": .array(keys.map { JSON(Int($0)) }), "modifiers": .array(modifiers.map { JSON(Int($0)) }),
            "buttons": .array(buttons.map { .string($0.rawValue) }), "relock": .bool(relock),
        ]
        return fields.serialized() + "\n"
    }

    public init?(line: String) {
        guard let fields = try? JSON.parse(line) else { return nil }
        func codes(_ key: String) -> [UInt16] { fields[key]?.array?.compactMap { $0.int.flatMap(UInt16.init(exactly:)) } ?? [] }
        self.init(
            keys: codes("keys"), modifiers: codes("modifiers"),
            buttons: fields["buttons"]?.array?.compactMap { $0.string.flatMap(RemoteButton.init) } ?? [],
            relock: fields["relock"]?.bool ?? false
        )
    }

    /// The events that let go of it all, with the pointer at `x`, `y`.
    public func releases(x: Double, y: Double) -> [RemoteEvent] {
        keys.map { .key($0, down: false, repeated: false, flags: 0, text: nil) }
            + buttons.map { .mouse(.up, $0, x: x, y: y, clicks: 1, flags: 0) }
            + modifiers.map { .modifier($0, flags: 0) }
    }
}
