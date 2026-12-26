// How each action reaches an app, decided from facts the macOS shell gathers
// right before acting. Pure, so every decision is unit-tested on any platform.
//
// The app the user has in front is usable too: the shell waits until the user
// has paused (UserPause) before acting on it, and otherwise acts the same way
// it does on a window behind theirs. The order is always the same:
//
// 1. Accessibility: press, confirm, select, set a value, insert text, open a
//    menu (AXShowMenu, pressing a pop-up button), raise. AX calls go to one
//    element of one app. They never move the pointer and never post events,
//    so they work on a window behind the user's, minimized, or on another Space.
// 2. Events posted to the app's process (CGEventPostToPid): clicks (right
//    clicks, modifier clicks and held clicks always go this way), drags,
//    wheel scrolls and keys, copy/paste chords included. They never move the
//    user's pointer and never go through the system's input stream. AppKit
//    routes mouse events by the window number Klein stamps on them, so they
//    are refused only where that cannot work: a hidden or minimized window,
//    one on another Space. Keys go to the app's focused window, so when the
//    target is not that window the shell first makes it the main window
//    (AXMain, and AXRaise when the app is frontmost) and routes again. Many
//    apps ignore input while inactive, so the shell checks that the window
//    changed afterwards and reports BACKGROUND_UNSUPPORTED when it did not.
// 3. Refusal (BACKGROUND_UNSUPPORTED, STALE_ELEMENT...) with what to do instead.
//
// Nothing here ever falls back to the system-wide event stream
// (kCGHIDEventTap) or warps the pointer. Activating an app is focus_window's
// alone, and the clipboard is touched only by paste, which restores it.

import Foundation

/// What is true of the target window right before an action.
public struct WindowFacts: Equatable {
    public var minimized: Bool
    public var appHidden: Bool
    /// On the current Space and on a screen.
    public var onScreen: Bool
    /// The app is the user's frontmost app. No longer a reason to refuse: the
    /// shell waits for the user to pause first (UserPause.needed).
    public var appIsFrontmost: Bool
    /// The window was matched to the app's accessibility window.
    public var axWindowFound: Bool
    /// Klein stopped sending this app events (only restored from an older
    /// Klein's suspensions; protocol 2 never sets it on its own).
    public var eventsDisabled: Bool
    /// The user has not resumed an app an older Klein suspended. Protocol 2
    /// never suspends; the plumbing stays for suspensions Klein hands back.
    public var appSuspended: Bool

    public init(
        minimized: Bool = false, appHidden: Bool = false, onScreen: Bool = true, appIsFrontmost: Bool = false,
        axWindowFound: Bool = true, eventsDisabled: Bool = false, appSuspended: Bool = false
    ) {
        self.minimized = minimized
        self.appHidden = appHidden
        self.onScreen = onScreen
        self.appIsFrontmost = appIsFrontmost
        self.axWindowFound = axWindowFound
        self.eventsDisabled = eventsDisabled
        self.appSuspended = appSuspended
    }
}

/// What is true of the element an action targets.
public struct ElementFacts: Equatable {
    public var role: String
    public var subrole: String?
    public var actions: [String]
    public var enabled: Bool
    public var inTargetWindow: Bool
    public var focusSettable: Bool
    public var selectedSettable: Bool
    public var valueSettable: Bool
    public var selectedTextSettable: Bool
    /// Inside an AXWebArea: web content. Writing its AXValue skips the page's
    /// input events, so React or Vue inputs revert it.
    public var inWebArea: Bool
    /// The app's focused element.
    public var isFocused: Bool

    public init(
        role: String, subrole: String? = nil, actions: [String] = [], enabled: Bool = true, inTargetWindow: Bool = true,
        focusSettable: Bool = false, selectedSettable: Bool = false, valueSettable: Bool = false,
        selectedTextSettable: Bool = false, inWebArea: Bool = false, isFocused: Bool = false
    ) {
        self.role = role
        self.subrole = subrole
        self.actions = actions
        self.enabled = enabled
        self.inTargetWindow = inTargetWindow
        self.focusSettable = focusSettable
        self.selectedSettable = selectedSettable
        self.valueSettable = valueSettable
        self.selectedTextSettable = selectedTextSettable
        self.inWebArea = inWebArea
        self.isFocused = isFocused
    }

    public var isSecure: Bool { subrole == "AXSecureTextField" || role == "AXSecureTextField" }
    public var isTextInput: Bool {
        ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXSecureTextField"].contains(role)
            || subrole == "AXSearchField"
    }
    public var opensMenu: Bool { Routes.menuRoles.contains(role) }
}

public enum MouseButton: String {
    case left, right, middle
}

public enum Plan: Equatable {
    /// Perform this AX action on the element.
    case axAction(String)
    /// Set AXFocused on the element (a text field takes the app's keyboard
    /// focus without the app activating). A no-op when it is focused already.
    case axFocus
    /// Set AXSelected on the element (rows, cells, tabs).
    case axSelect
    /// Replace the element's AXValue.
    case axSetValue
    /// Insert at the caret through AXSelectedText, which runs a real editing
    /// insertion (web pages get their input events). With selectAll, the shell
    /// first selects all the text, so the insertion replaces it.
    case axInsertText(selectAll: Bool)
    /// Post events to the app's process.
    case events
    /// Keys go to the app's focused window and the target is not it: make the
    /// target the app's main window (AXMain, plus AXRaise when the app is
    /// frontmost), then gather the facts again and route again. A second
    /// `mainThenEvents` means it did not take: refuse with Routes.mainRefusal.
    case mainThenEvents
    /// Press the app's Edit > Paste menu item through accessibility (paste
    /// into an app whose window is minimized or hidden, where keys cannot go).
    case pasteMenuItem
    /// Move the nearest scroll bar's AXValue.
    case axScrollBar
    case refuse(ErrorCode, String)
}

public enum Routes {
    /// Roles whose press opens a menu. Allowed since protocol 2: the open menu
    /// shows up in get_window_state, and the agent picks an item or presses Escape.
    public static let menuRoles: Set<String> = ["AXPopUpButton", "AXMenuButton", "AXMenuBarItem", "AXMenuBar"]

    static let backgroundAdvice =
        "Use an element action instead (get_window_state lists each element's actions), or call request_handoff and let the user do this step."

    static let staleRefusal = Plan.refuse(.staleElement, "that element is not in this window any more; call get_window_state again")

    /// Keys still went to another window after Klein made the target the app's main window.
    public static let mainRefusal = Plan.refuse(
        .backgroundUnsupported,
        "keys go to the app's focused window, and Klein could not make this window the focused one through accessibility. Use an element action, or call focus_window to bring the window forward (the user will see it), then try again."
    )

    /// Why events posted to the app could not reach this window, or nil when they may be posted.
    public static func eventRefusal(_ facts: WindowFacts) -> String? {
        if facts.eventsDisabled {
            return "Klein stopped sending this app input events until the user resumes it"
        }
        if facts.minimized { return "the window is minimized" }
        if facts.appHidden { return "the app is hidden" }
        if !facts.onScreen { return "the window is not on the current Space" }
        if !facts.axWindowFound { return "Klein could not confirm the window through accessibility" }
        return nil
    }

    /// Keys need events, and the app's focused window to be the target: the plan for posting keys.
    static func keyPlan(_ facts: WindowFacts, focusedWindowIsTarget: Bool, _ what: String) -> Plan {
        if let reason = eventRefusal(facts) { return refuseEvents(reason, what) }
        return focusedWindowIsTarget ? .events : .mainThenEvents
    }

    /// Every route refuses while the app is suspended.
    public static func suspended(_ facts: WindowFacts) -> Plan? {
        guard facts.appSuspended else { return nil }
        return .refuse(
            .appSuspended,
            "an earlier action on this app took the user's focus, so Klein stopped acting on it until the user resumes Klein Computer."
        )
    }

    static func refuseEvents(_ reason: String, _ what: String) -> Plan {
        .refuse(.backgroundUnsupported, "Klein cannot \(what) here: \(reason). \(backgroundAdvice)")
    }

    /// A click at an element, given by id (`byId`) or found under a point in the screenshot.
    /// `posted` asks for posted events whatever the element: modifiers, a held press.
    public static func click(
        element: ElementFacts?, byId: Bool, button: MouseButton, count: Int, facts: WindowFacts, posted: Bool = false
    ) -> Plan {
        if let refusal = suspended(facts) { return refusal }
        if let element {
            if !element.inTargetWindow {
                if byId { return staleRefusal }
                return .refuse(
                    .backgroundUnsupported,
                    "another of the app's windows covers that point, so the app would send the click there. Use an element id from get_window_state."
                )
            }
            if !element.enabled { return .refuse(.failed, "that element is disabled") }
            // Right and middle clicks, modifier clicks and held presses have no accessibility equivalent.
            if button == .left, !posted {
                if count >= 2 {
                    if element.actions.contains("AXOpen") { return .axAction("AXOpen") }
                } else {
                    if element.isTextInput, element.focusSettable { return .axFocus }
                    if element.actions.contains("AXPress") { return .axAction("AXPress") }
                    if element.selectedSettable { return .axSelect }
                    if element.actions.contains("AXPick") { return .axAction("AXPick") }
                    if element.actions.contains("AXConfirm") { return .axAction("AXConfirm") }
                }
            }
        } else if byId {
            return staleRefusal
        }
        if let reason = eventRefusal(facts) { return refuseEvents(reason, "click") }
        return .events
    }

    /// A drag between two points; each end may have come from an element id.
    public static func drag(from: ElementFacts?, to: ElementFacts?, facts: WindowFacts) -> Plan {
        if let refusal = suspended(facts) { return refusal }
        if from?.inTargetWindow == false || to?.inTargetWindow == false { return staleRefusal }
        if let reason = eventRefusal(facts) { return refuseEvents(reason, "drag") }
        return .events
    }

    /// Typing text into an element (given by id, or the window's focused element).
    public static func type(element: ElementFacts?, replace: Bool, facts: WindowFacts, focusedWindowIsTarget: Bool) -> Plan {
        if let refusal = suspended(facts) { return refusal }
        guard let element else {
            // The app's focused field is in another of its windows: make this one main, then look again.
            if !focusedWindowIsTarget, eventRefusal(facts) == nil { return .mainThenEvents }
            return .refuse(
                .backgroundUnsupported,
                "this window has no focused text field Klein can find. Pass the field's element id from get_window_state."
            )
        }
        if !element.inTargetWindow { return staleRefusal }
        if !element.enabled { return .refuse(.failed, "that field is disabled") }
        if element.inWebArea {
            // Setting AXValue on web content skips beforeinput/input, so the page reverts it.
            if element.selectedTextSettable { return .axInsertText(selectAll: replace) }
            // In another window the field cannot be the focused one yet: route again once that window is main.
            if !focusedWindowIsTarget { return keyPlan(facts, focusedWindowIsTarget: false, "type") }
            if element.isFocused { return keyPlan(facts, focusedWindowIsTarget: true, "type") }
            return .refuse(
                .backgroundUnsupported,
                "this web field does not take text through accessibility, and typed keys would need it to be the app's focused field. Click it first, then type."
            )
        }
        if replace, element.valueSettable { return .axSetValue }
        if element.selectedTextSettable { return .axInsertText(selectAll: replace) }
        if !focusedWindowIsTarget { return keyPlan(facts, focusedWindowIsTarget: false, "type") }
        if !element.isFocused {
            return .refuse(
                .backgroundUnsupported,
                "the field does not accept text through accessibility and is not the app's focused field, so typed keys would land elsewhere. Click it first, then type."
            )
        }
        return keyPlan(facts, focusedWindowIsTarget: true, "type")
    }

    /// One key chord. `element` is the one the agent named, if any; `focused`
    /// is the app's real focused element, which is where posted keys land.
    public static func key(
        _ combo: KeyCombo, element: ElementFacts?, focused: ElementFacts?, facts: WindowFacts, focusedWindowIsTarget: Bool
    ) -> Plan {
        if let refusal = suspended(facts) { return refusal }
        if let element {
            if !element.inTargetWindow { return staleRefusal }
            if combo.modifiers.isEmpty {
                let actions = element.actions
                switch combo.name {
                case "return", "kp_enter":
                    if actions.contains("AXConfirm") { return .axAction("AXConfirm") }
                    if !element.isTextInput, actions.contains("AXPress") { return .axAction("AXPress") }
                case "escape":
                    if actions.contains("AXCancel") { return .axAction("AXCancel") }
                case "space":
                    if !element.isTextInput, actions.contains("AXPress") { return .axAction("AXPress") }
                case "up", "right":
                    if !element.isTextInput, actions.contains("AXIncrement") { return .axAction("AXIncrement") }
                case "down", "left":
                    if !element.isTextInput, actions.contains("AXDecrement") { return .axAction("AXDecrement") }
                default:
                    break
                }
            }
            // In another window the element cannot be the focused one yet: route again once that window is main.
            if focusedWindowIsTarget, !element.isFocused {
                return .refuse(
                    .backgroundUnsupported,
                    "keys go to the app's focused element, and that is not it. Click the element first (or use one of its actions), then press the key."
                )
            }
        }
        return keyPlan(facts, focusedWindowIsTarget: focusedWindowIsTarget, "press keys")
    }

    /// paste: Command-V to the app, or its Edit > Paste menu item where keys
    /// cannot go. `element` is the field to paste into (named and focused
    /// first, or the app's focused element).
    public static func paste(element: ElementFacts?, facts: WindowFacts, focusedWindowIsTarget: Bool) -> Plan {
        if let refusal = suspended(facts) { return refusal }
        if let element {
            if !element.inTargetWindow { return staleRefusal }
            if !element.enabled { return .refuse(.failed, "that field is disabled") }
        }
        if let reason = eventRefusal(facts) {
            // The menu item pastes into the app's focused window, so only when that is the target.
            if focusedWindowIsTarget, !facts.eventsDisabled { return .pasteMenuItem }
            return refuseEvents(reason, "paste")
        }
        return focusedWindowIsTarget ? .events : .mainThenEvents
    }

    /// Scrolling at a point or an element: wheel events when they can reach the window, else the scroll bar through accessibility.
    public static func scroll(element: ElementFacts?, facts: WindowFacts, hasScrollBar: Bool) -> Plan {
        if let refusal = suspended(facts) { return refusal }
        if let element, !element.inTargetWindow { return staleRefusal }
        guard let reason = eventRefusal(facts) else { return .events }
        if hasScrollBar { return .axScrollBar }
        return refuseEvents(reason, "scroll")
    }

    /// set_value: a text field's text, a slider's number, a checkbox's state.
    public static func setValue(element: ElementFacts, facts: WindowFacts) -> Plan {
        if let refusal = suspended(facts) { return refusal }
        if !element.inTargetWindow { return staleRefusal }
        if !element.enabled { return .refuse(.failed, "that element is disabled") }
        if element.isTextInput, element.inWebArea {
            if element.selectedTextSettable { return .axInsertText(selectAll: true) }
            return .refuse(
                .backgroundUnsupported,
                "this web field does not take text through accessibility. Click it, then use type_text, or use paste."
            )
        }
        if element.valueSettable { return .axSetValue }
        if element.opensMenu {
            return .refuse(
                .backgroundUnsupported,
                "this pop-up's choice cannot be set through accessibility. Press it (click, or perform_action \"show menu\"), then pick the item from the menu get_window_state shows."
            )
        }
        return .refuse(.backgroundUnsupported, "that element's value cannot be set through accessibility. \(backgroundAdvice)")
    }

    /// perform_action with a raw AX action name the element lists. Menus,
    /// raising and Copy/Paste actions are all allowed.
    public static func performAction(_ action: String, element: ElementFacts, facts: WindowFacts) -> Plan {
        if let refusal = suspended(facts) { return refusal }
        if !element.inTargetWindow { return staleRefusal }
        if let reason = actionRefusal(action, role: element.role) { return .refuse(.backgroundUnsupported, reason) }
        if !element.enabled { return .refuse(.failed, "that element is disabled") }
        return .axAction(action)
    }

    /// Why perform_action may not run `action` on an element with `role`, or
    /// nil. Since protocol 2 nothing is refused by name (opening menus,
    /// raising and Copy/Paste are all fine); Tree lists what this allows.
    public static func actionRefusal(_ action: String, role: String) -> String? {
        nil
    }

    /// Why select_text may not set this element's selection, or nil when it may.
    public static func selectTextRefusal(element: ElementFacts, facts: WindowFacts, rangeSettable: Bool) -> Plan? {
        if let refusal = suspended(facts) { return refusal }
        if !element.inTargetWindow { return staleRefusal }
        if !rangeSettable {
            return .refuse(.backgroundUnsupported, "that element's text selection cannot be set through accessibility. \(backgroundAdvice)")
        }
        return nil
    }
}

/// Waiting for the user to pause before acting on the app they have in front.
/// Mouse moves do not count as working; keys, clicks, drags and wheel scrolls do.
public enum UserPause {
    /// How long the user must have been still.
    public static let quiet: Double = 1.5
    /// How long Klein waits for that before giving up.
    public static let maxWait: Double = 10

    public enum Step: Equatable {
        /// The user has paused: act now.
        case go
        /// Check again after this many seconds.
        case wait(Double)
        /// The user kept working past maxWait.
        case giveUp
    }

    /// Whether an action on this window must wait for the user first.
    public static func needed(_ facts: WindowFacts) -> Bool { facts.appIsFrontmost }

    /// The next step, given `idle` seconds since the user's last key, click,
    /// drag or scroll and `waited` seconds of waiting so far.
    public static func step(idle: Double, waited: Double) -> Step {
        if idle >= quiet { return .go }
        if waited >= maxWait { return .giveUp }
        return .wait(max(0.05, min(quiet - idle, maxWait - waited, 0.25)))
    }

    /// The result's note after a wait, or nil when it was too short to mention.
    public static func note(waited: Double, app: String) -> String? {
        guard waited >= 0.05 else { return nil }
        return "Waited \(String(format: "%.1f", waited)) s for the user to pause in \(app)."
    }

    public static func refusal(app: String) -> HelperError {
        HelperError(
            .backgroundUnsupported,
            "the user kept working in \(app); try again in a moment or call request_handoff."
        )
    }
}

/// select_text's search: where `text` is in an element's value.
public enum TextSelection {
    public enum Kind: String {
        case text
        case cursorBefore = "cursor_before"
        case cursorAfter = "cursor_after"
    }

    /// The match's UTF-16 range (what AXSelectedTextRange counts in), or nil.
    /// `prefix` and `suffix` must touch the match when given; among several
    /// matches the first that fits wins. An exact-case match is preferred over
    /// a case-insensitive one.
    public static func find(_ text: String, in value: String, prefix: String? = nil, suffix: String? = nil) -> (location: Int, length: Int)? {
        guard !text.isEmpty else { return nil }
        let haystack = value as NSString
        for options: NSString.CompareOptions in [[], [.caseInsensitive]] {
            var searchFrom = 0
            while searchFrom <= haystack.length {
                let found = haystack.range(of: text, options: options, range: NSRange(location: searchFrom, length: haystack.length - searchFrom))
                if found.location == NSNotFound { break }
                let before = haystack.substring(to: found.location)
                let after = haystack.substring(from: found.location + found.length)
                let prefixFits = prefix.map { $0.isEmpty || fits(before, $0, options, atEnd: true) } ?? true
                let suffixFits = suffix.map { $0.isEmpty || fits(after, $0, options, atEnd: false) } ?? true
                if prefixFits, suffixFits { return (found.location, found.length) }
                searchFrom = found.location + 1
            }
        }
        return nil
    }

    /// Whether `side` ends (or starts) with `part`, ignoring whitespace where they meet.
    static func fits(_ side: String, _ part: String, _ options: NSString.CompareOptions, atEnd: Bool) -> Bool {
        let insensitive = options.contains(.caseInsensitive)
        let a = insensitive ? side.lowercased() : side
        let b = insensitive ? part.lowercased() : part
        if atEnd { return a.hasSuffix(b) || a.trimmingCharacters(in: .whitespacesAndNewlines).hasSuffix(b.trimmingCharacters(in: .whitespacesAndNewlines)) }
        return a.hasPrefix(b) || a.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix(b.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// The range to select for a match.
    public static func selection(_ match: (location: Int, length: Int), kind: Kind) -> (location: Int, length: Int) {
        switch kind {
        case .text: return match
        case .cursorBefore: return (match.location, 0)
        case .cursorAfter: return (match.location + match.length, 0)
        }
    }
}

/// Where a drag or a held click is sent: points between two ends.
public enum DragPath {
    /// `steps` evenly spaced points after `from`, ending at `to`.
    public static func points(from: (x: Double, y: Double), to: (x: Double, y: Double), steps: Int) -> [(x: Double, y: Double)] {
        let count = max(1, steps)
        return (1...count).map { index in
            let t = Double(index) / Double(count)
            return (from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t)
        }
    }
}

/// What the shell reads from the window before and after posting events, to
/// tell whether the app did anything with them.
public struct Fingerprint: Equatable {
    /// The focused element's role and frame.
    public var focused: String?
    public var value: String?
    public var selection: String?
    public var title: String?
    /// A hash of a small capture of the window, when Screen Recording is granted.
    public var image: UInt64?

    public init(focused: String? = nil, value: String? = nil, selection: String? = nil, title: String? = nil, image: UInt64? = nil) {
        self.focused = focused
        self.value = value
        self.selection = selection
        self.title = title
        self.image = image
    }
}

public enum Effect {
    /// The events changed nothing Klein can see. Only claimed when both sides
    /// have a window image: without one, a click may well have worked.
    public static func eventsIgnored(before: Fingerprint, after: Fingerprint) -> Bool {
        before.image != nil && after.image != nil && before == after
    }

    /// The refusal for events the app ignored.
    public static func ignoredRefusal(_ what: String) -> HelperError {
        HelperError(
            .backgroundUnsupported,
            "the app ignored the \(what) sent in the background: nothing in the window changed. Many apps only take clicks and keys while they are in front. \(Routes.backgroundAdvice)"
        )
    }

    /// Whether an AX text write landed: the field reads back the new text.
    /// Nil `after` (the field cannot be read) proves nothing either way.
    public static func writeLanded(text: String, replace: Bool, before: String?, after: String?) -> Bool {
        guard let after else { return true }
        let normalize = { (value: String) in value.trimmed.replacingOccurrencesOfNewlines() }
        if replace { return normalize(after) == normalize(text) }
        if text.isEmpty { return true }
        guard normalize(after).contains(normalize(text)) else { return false }
        // Text that was there already proves nothing: the field must have changed.
        if let before, before.contains(text) { return after != before }
        return true
    }
}

extension String {
    func replacingOccurrencesOfNewlines() -> String {
        var out = ""
        for character in self { out.append(character == "\r\n" || character == "\r" ? "\n" : character) }
        return out
    }
}

/// What Klein samples before and after every action: which app is in front.
/// The pointer and the clipboard's change counter are sampled too (tests use
/// them), but since protocol 2 neither counts against an action: Klein never
/// warps the pointer, and paste changes the clipboard on purpose.
public struct ForegroundSample: Equatable {
    public var frontmostPid: Int32?
    /// CG global coordinates (origin top left), like the points Klein aims events at.
    public var cursorX: Double
    public var cursorY: Double
    /// NSPasteboard.general.changeCount: a counter, never the contents.
    public var pasteboardChangeCount: Int

    public init(frontmostPid: Int32?, cursorX: Double, cursorY: Double, pasteboardChangeCount: Int = 0) {
        self.frontmostPid = frontmostPid
        self.cursorX = cursorX
        self.cursorY = cursorY
        self.pasteboardChangeCount = pasteboardChangeCount
    }
}

/// An app that came to the front while Klein acted.
public struct FocusChange: Equatable {
    /// The app that came forward, when known.
    public var pid: Int32?
    /// Whether that app is the one Klein acted on.
    public var isTarget: Bool
    /// The app to give the user's focus back to; nil when the user pressed a
    /// key or clicked meanwhile (their focus is theirs to move).
    public var restoreFocusTo: Int32?
    /// The user pressed a key or clicked during the action.
    public var userInput: Bool

    public init(pid: Int32?, isTarget: Bool, restoreFocusTo: Int32?, userInput: Bool = false) {
        self.pid = pid
        self.isTarget = isTarget
        self.restoreFocusTo = restoreFocusTo
        self.userInput = userInput
    }

    /// The result's note. `name` names the app that came forward; `returned`
    /// says whether the focus is back with the app the user had in front.
    public func note(name: String, returned: Bool) -> String {
        let came = "\(name) came to the front during this action"
        if userInput { return "\(came); the user was using the keyboard or mouse, so Klein left the focus where it is." }
        if returned { return "\(came); Klein gave the focus back to the app the user had in front." }
        if restoreFocusTo == nil { return "\(came)." }
        return "\(came), and Klein could not give the focus back to the app the user had in front."
    }
}

public enum ForegroundCheck {
    /// The app that came to the front during an action, or nil.
    ///
    /// `activatedPids` are the apps macOS reported activating while the action
    /// ran (and settled); `userInput` is whether the user pressed a key or
    /// clicked meanwhile (mouse moves do not count). Without user input, any
    /// change of the frontmost app is Klein's doing, whichever app it went to
    /// (a link opening the browser, an Open panel), and the focus goes back.
    /// With user input, only the target itself coming forward is reported, and
    /// the focus stays where it is. Never a reason to fail or suspend.
    public static func focusChange(
        before: ForegroundSample, after: ForegroundSample, targetPid: Int32, activatedPids: [Int32] = [], userInput: Bool = false
    ) -> FocusChange? {
        let switched = after.frontmostPid != before.frontmostPid || activatedPids.contains { $0 != before.frontmostPid }
        guard switched else { return nil }
        if userInput {
            let targetCame = after.frontmostPid == targetPid || activatedPids.contains(targetPid)
            guard targetCame, before.frontmostPid != targetPid else { return nil }
            return FocusChange(pid: targetPid, isTarget: true, restoreFocusTo: nil, userInput: true)
        }
        let forward = after.frontmostPid != before.frontmostPid ? after.frontmostPid : activatedPids.last { $0 != before.frontmostPid }
        let isTarget = forward == targetPid || activatedPids.contains(targetPid)
        return FocusChange(pid: isTarget ? targetPid : forward, isTarget: isTarget, restoreFocusTo: before.frontmostPid)
    }
}
