// The helper's commands. Klein sends one JSON request per line on stdin and
// gets one answer per line on stdout, in order (see KleinComputerCore's
// Protocol.swift). Every command that touches a window:
//
// 1. resolves the window through the window server and refuses hard-blocked
//    apps (Policy.hardBlock on the owning process, every time);
// 2. gathers facts and lets Routes decide how the action may reach the app;
// 3. when the app is the one the user has in front, waits until the user has
//    paused (no key, click, drag or scroll for 1.5 s; Stop ends the wait);
// 4. samples the frontmost app before and after (ForegroundCheck): when an
//    app came forward and the user pressed no key and clicked nothing, gives
//    the focus back; either way the result says so in its `note`;
// 5. checks that events did something, and that AX text writes read back.
//
// focus_window is the one command that brings a window forward on purpose,
// and paste the one that borrows the clipboard (and puts it back).

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import KleinComputerCore

public let helperVersion = "0.1.0"

struct ListedApp {
    let identity: AppIdentity
    let path: String?
}

/// A window's latest get_window_state, and what carries over to the next one.
struct Snapshot {
    let rev: Int
    /// Element id -> element, for every element in the latest tree.
    let elements: [Int: AXUIElement]
    /// The window's element ids: an element keeps its id across calls (ElementIds.swift).
    var ids: ElementIds<AXUIElement>
    /// Every rev this window's trees came with. Revs count across windows, so
    /// an older rev of this window can be told from another window's.
    var revs: Set<Int>
    /// The tree the agent last read whole or as a diff (a query shows only
    /// part of it): what the next diff is from.
    var shown: (rev: Int, lines: [TreeLine])?
    let at: Date
    /// The settle before it waited its limit out for something that kept loading.
    var settleTimedOut: Bool
}

/// The window an action targets, resolved and checked.
struct Target {
    let info: WindowInfo
    let identity: AppIdentity
    let app: AXUIElement
    let window: AXUIElement?

    var pid: pid_t { info.pid }
    var id: CGWindowID { info.id }
    var geometry: ShotGeometry { ShotGeometry(frame: info.frame) }
    var name: String { identity.name ?? identity.bundleId ?? "the app" }
}

public final class Helper {
    /// Klein's own processes: hard-blocked whatever they are called.
    public private(set) var kleinPids: Set<pid_t>
    /// Each window's latest tree and element ids, forgotten when the window closes.
    var snapshots: [CGWindowID: Snapshot] = [:]
    var nextRev = 1
    /// Apps whose events took the user's focus or pointer: no more events.
    var eventsDisabled: Set<pid_t> = []
    /// Apps where an action took the user's focus, pointer or clipboard: nothing at all until resume.
    var suspended: [pid_t: String] = [:]
    var accessibilityRequested: Set<pid_t> = []
    let monitor = ForegroundMonitor.shared
    /// How long an action's effects get to show before the after-sample.
    var settle: TimeInterval = 0.25
    /// Klein's Stop for the request being handled (HelperMain's reader thread sets it).
    public let cancellation = Cancellation()

    /// When Klein last acted on each app (get_window_state lets it settle after).
    var lastActionAt: [pid_t: Date] = [:]
    /// Sentences for the current request's result `note`.
    var notes: [String] = []
    /// The current request already waited for the user to pause.
    var waitedForUser = false
    /// Where the agent cursor goes before the current request's action lands (global point), if anywhere.
    var cursorAt: CGPoint?
    /// When the user paused in the app in front, for this request: a key or
    /// click after it means they are back, and Klein holds off.
    var pausedAt: Date?

    public init(kleinPids: Set<pid_t> = []) {
        self.kleinPids = kleinPids
        AX.setGlobalTimeout()
    }

    /// Answers one request line.
    public func handle(_ line: String) -> String {
        let request: Request
        do {
            request = try Request.parse(line)
        } catch let error as HelperError {
            return Response.failure(.null, error)
        } catch {
            return Response.failure(.null, HelperError.invalid("\(error)"))
        }
        cancellation.begin(request.id)
        defer { cancellation.end() }
        notes = []
        waitedForUser = false
        cursorAt = nil
        pausedAt = nil
        do {
            return Response.ok(request.id, withNotes(try run(request.command, Args(request.args))))
        } catch let error as HelperError {
            return Response.failure(request.id, error)
        } catch {
            return Response.failure(request.id, HelperError(.failed, "\(error)"))
        }
    }

    func run(_ command: String, _ args: Args) throws -> JSON {
        switch command {
        case "hello": return try hello(args)
        case "status": return status()
        case "request_permission": return try requestPermission(args)
        case "resume": return try resume(args)
        case "list_apps": return try listApps(args)
        case "launch_app": return try launchApp(args)
        case "list_windows": return try listWindows(args)
        case "get_window_state": return try windowState(args)
        case "click": return try click(args)
        case "type_text": return try typeText(args)
        case "press_key": return try pressKey(args)
        case "scroll": return try scroll(args)
        case "set_value": return try setValue(args)
        case "perform_action": return try performAction(args)
        case "close_window": return try closeWindow(args)
        case "drag": return try drag(args)
        case "paste": return try paste(args)
        case "select_text": return try selectText(args)
        case "focus_window": return try focusWindow(args)
        case "clipboard":
            throw HelperError(
                .backgroundUnsupported,
                "Klein does not read or hand out the user's clipboard on macOS. Use paste to put text into a field (the clipboard is restored afterwards), and get_window_state to read text."
            )
        default:
            throw HelperError(.unknownCommand, "unknown command \(command)")
        }
    }

    /// The result with this request's notes added to its `note`.
    func withNotes(_ result: JSON) -> JSON {
        guard !notes.isEmpty, case var .object(fields) = result else { return result }
        fields["note"] = .string(([fields["note"]?.string].compactMap { $0 } + notes).joined(separator: " "))
        return .object(fields)
    }

    // MARK: - Session

    func permissions() -> [String: JSON] {
        ["accessibility": .bool(Permissions.accessibility), "screen_recording": .bool(Permissions.screenRecording)]
    }

    func hello(_ args: Args) throws -> JSON {
        if let value = args.values["klein_pids"], !value.isNull {
            guard let items = value.array, items.count <= 256 else { throw HelperError.invalid("klein_pids must be an array of process ids") }
            for item in items {
                guard let pid = item.int, pid > 0, pid <= Int(Int32.max) else {
                    throw HelperError.invalid("klein_pids must be an array of process ids")
                }
                kleinPids.insert(pid_t(pid))
            }
        }
        // Klein keeps the apps a violation suspended, and hands them back to every new helper.
        for (pid, reason) in try args.suspensions("suspended") {
            suspended[pid] = reason
            eventsDisabled.insert(pid)
        }
        var result = permissions()
        result["protocol"] = JSON(protocolVersion)
        result["version"] = JSON(helperVersion)
        result["pid"] = JSON(Int(getpid()))
        // The numbers, e.g. "27.0" (operatingSystemVersionString is prose: "Version 27.0 (Build 26A428)").
        let os = ProcessInfo.processInfo.operatingSystemVersion
        result["macos"] = JSON("\(os.majorVersion).\(os.minorVersion)" + (os.patchVersion > 0 ? ".\(os.patchVersion)" : ""))
        return .object(result)
    }

    func status() -> JSON {
        var result = permissions()
        result["protocol"] = JSON(protocolVersion)
        result["version"] = JSON(helperVersion)
        result["suspended"] = .array(suspended.keys.sorted().map { JSON(Int($0)) })
        return .object(result)
    }

    /// The error for an app Klein stopped acting on, with what Klein needs to keep it suspended and offer Resume.
    func suspendedError(_ target: Target, _ message: String) -> HelperError {
        HelperError(
            .appSuspended, message,
            data: [
                "pid": JSON(Int(target.pid)),
                "app_id": JSON(target.identity.bundleId),
                "reason": .string(suspended[target.pid] ?? "an earlier action took the user's focus"),
            ]
        )
    }

    /// A refusal plan as an error.
    func refusal(_ code: ErrorCode, _ message: String, _ target: Target) -> HelperError {
        code == .appSuspended ? suspendedError(target, message) : HelperError(code, message)
    }

    func requestPermission(_ args: Args) throws -> JSON {
        switch try args.requiredString("permission", maxLength: 32) {
        case "accessibility":
            return ["granted": .bool(onMain { Permissions.requestAccessibility() })]
        case "screen_recording":
            return ["granted": .bool(onMain { Permissions.requestScreenRecording() })]
        default:
            throw HelperError.invalid("permission must be accessibility or screen_recording")
        }
    }

    /// The user resumed Klein Computer: act on suspended apps again.
    func resume(_ args: Args) throws -> JSON {
        if let pid = try args.int("pid", min: 1, max: Int(Int32.max)) {
            suspended[pid_t(pid)] = nil
            eventsDisabled.remove(pid_t(pid))
        } else {
            suspended.removeAll()
            eventsDisabled.removeAll()
        }
        return status()
    }

    // MARK: - Apps and windows

    func blockFields(_ identity: AppIdentity, pid: pid_t?) -> [String: JSON] {
        var fields: [String: JSON] = [:]
        if let appClass = Policy.appClass(identity) { fields["app_class"] = .string(appClass) }
        if let reason = Policy.hardBlock(identity, pid: pid, kleinPids: kleinPids) {
            fields["block_reason"] = .string(reason)
            fields["blocked"] = .string(Policy.blockText(reason))
        }
        return fields
    }

    func listApps(_ args: Args) throws -> JSON {
        let query = try args.string("query", maxLength: 200)?.lowercased()
        var pids: [String: [pid_t]] = [:]
        var names: [String: String] = [:]
        let running = onMain { NSWorkspace.shared.runningApplications }
        for app in running where app.activationPolicy == .regular {
            guard let id = app.bundleIdentifier else { continue }
            pids[id, default: []].append(app.processIdentifier)
            names[id] = app.localizedName ?? id
        }
        var identities: [String: ListedApp] = [:]
        for app in Apps.installed() { identities[app.bundleId] = ListedApp(identity: app.identity, path: app.url.path) }
        for app in running where app.activationPolicy == .regular {
            guard let id = app.bundleIdentifier, identities[id] == nil else { continue }
            identities[id] = ListedApp(identity: Apps.identity(app.processIdentifier), path: app.bundleURL?.path)
        }
        var apps: [JSON] = []
        for id in identities.keys.sorted() {
            guard let entry = identities[id] else { continue }
            let name = entry.identity.name ?? names[id] ?? id
            if let query, !query.isEmpty, !id.lowercased().contains(query), !name.lowercased().contains(query) { continue }
            let running = pids[id] ?? []
            var fields = blockFields(entry.identity, pid: nil)
            for pid in running {
                if let reason = Policy.hardBlock(entry.identity, pid: pid, kleinPids: kleinPids) {
                    fields["block_reason"] = .string(reason)
                    fields["blocked"] = .string(Policy.blockText(reason))
                }
            }
            fields["app_id"] = .string(id)
            fields["name"] = .string(name)
            fields["path"] = JSON(entry.path)
            fields["running"] = .bool(!running.isEmpty)
            fields["pids"] = .array(running.map { JSON(Int($0)) })
            apps.append(.object(fields))
        }
        return ["apps": .array(apps)]
    }

    func launchApp(_ args: Args) throws -> JSON {
        let id = try args.requiredString("app_id", maxLength: 255)
        let arguments = try args.strings("args", maxItems: 32, maxLength: 4096) ?? []
        var url: URL?
        if let text = try args.string("url", maxLength: 8192) {
            guard let parsed = URL(string: text), parsed.scheme != nil else { throw HelperError.invalid("url must be an absolute URL") }
            url = parsed
        }
        let identity = Apps.identity(bundleId: id)
        if let reason = Policy.hardBlock(identity) {
            throw HelperError(.appBlocked, "\(identity.name ?? id) is \(Policy.blockText(reason)); Klein never lets an agent use it.")
        }
        if cancellation.isCancelled { throw HelperError(.failed, "stopped before \(identity.name ?? id) was opened") }
        // Opening a URL in the app the user has in front opens a tab or window under their typing: wait for a pause.
        if let running = onMain({ NSRunningApplication.runningApplications(withBundleIdentifier: id).first?.processIdentifier }) {
            try waitForUserPause(pid: running, name: identity.name ?? id)
            if let pausedAt, monitor.userInput(since: pausedAt) { throw Self.userBack(identity.name ?? id) }
        }
        let start = Date()
        let before = monitor.sample()
        let pid = try Apps.launch(bundleId: id, arguments: arguments, url: url)
        // Wait for its first window; apps that activate themselves do it while they open it.
        var windows: [WindowInfo] = []
        let deadline = Date().addingTimeInterval(10)
        while Date() < deadline, !cancellation.isCancelled {
            windows = Windows.all().filter { $0.pid == pid }
            if !windows.isEmpty { break }
            Thread.sleep(forTimeInterval: 0.2)
        }
        Thread.sleep(forTimeInterval: settle)
        let result: [String: JSON] = [
            "pid": JSON(Int(pid)),
            "app_id": .string(id),
            "windows": .array(windows.map { JSON(Int($0.id)) }),
        ]
        lastActionAt[pid] = Date()
        // An app that puts itself in front as it opens (macOS asked it not to) gives the focus back, unless the
        // user pressed a key or clicked meanwhile: moving the mouse does not make the new window their choice.
        let after = monitor.sample()
        if let change = ForegroundCheck.focusChange(
            before: before, after: after, targetPid: pid, activatedPids: monitor.activations(since: start), userInput: monitor.userInput(since: start)
        ) {
            noteFocusChange(change, after: after, targetName: identity.name ?? id)
        }
        return .object(result)
    }

    func listWindows(_ args: Args) throws -> JSON {
        let pidFilter = try args.int("pid", min: 1, max: Int(Int32.max)).map { pid_t($0) }
        let appFilter = try args.string("app_id", maxLength: 255)
        var windows = Windows.all()
        if let pidFilter { windows = windows.filter { $0.pid == pidFilter } }
        let onScreen = Windows.onScreenIds()
        let frontmost = monitor.frontmostPid()
        var identities: [pid_t: AppIdentity] = [:]
        for pid in Set(windows.map(\.pid)) {
            identities[pid] = Apps.identity(pid, ownerName: windows.first { $0.pid == pid }?.ownerName)
        }
        if let appFilter {
            windows = windows.filter { identities[$0.pid]?.bundleId?.lowercased() == appFilter.lowercased() }
        }
        // Hard-blocked apps are decided first: Klein never asks them anything.
        var blocked: Set<pid_t> = []
        for pid in Set(windows.map(\.pid)) {
            let identity = identities[pid] ?? AppIdentity(bundleId: nil, name: nil)
            if Policy.hardBlock(identity, pid: pid, kleinPids: kleinPids) != nil { blocked.insert(pid) }
        }
        // AX knows titles without Screen Recording, and which windows are minimized.
        // Each app gets a short budget, so one that hangs cannot stall the listing.
        var axWindows: [CGWindowID: (title: String?, minimized: Bool)] = [:]
        if Permissions.accessibility {
            let listDeadline = Date().addingTimeInterval(4)
            for pid in Set(windows.map(\.pid)).subtracting(blocked).sorted() {
                guard Date() < listDeadline else { break }
                let appDeadline = Date().addingTimeInterval(1)
                let app = AX.limited(AXUIElementCreateApplication(pid), 0.5)
                for window in AX.elements(app, Attr.windows) {
                    guard Date() < appDeadline else { break }
                    AX.limited(window, 0.5)
                    guard let id = AX.windowId(window) else { continue }
                    axWindows[id] = (AX.string(window, Attr.title), AX.bool(window, Attr.minimized) ?? false)
                }
            }
        }
        var out: [JSON] = []
        for window in windows {
            let identity = identities[window.pid] ?? AppIdentity(bundleId: nil, name: window.ownerName)
            var fields = blockFields(identity, pid: window.pid)
            fields["window_id"] = JSON(Int(window.id))
            fields["pid"] = JSON(Int(window.pid))
            fields["app_id"] = JSON(identity.bundleId)
            fields["app_name"] = JSON(identity.name)
            if blocked.contains(window.pid) {
                // Only that it exists and why it is off limits: a password manager's or
                // Klein's window title (an entry name, a chat title) never leaves the helper.
                guard onScreen.contains(window.id) else { continue }
                out.append(.object(fields))
                continue
            }
            let ax = axWindows[window.id]
            // Off-screen buffers and windows on other Spaces that AX does not know are not windows the agent can use.
            guard onScreen.contains(window.id) || ax != nil else { continue }
            let title = [ax?.title, window.title].compactMap { $0 }.first { !$0.isEmpty }
            fields["title"] = JSON(title)
            fields["x"] = JSON(window.frame.x)
            fields["y"] = JSON(window.frame.y)
            fields["width"] = JSON(window.frame.width)
            fields["height"] = JSON(window.frame.height)
            fields["on_screen"] = .bool(onScreen.contains(window.id))
            fields["minimized"] = .bool(ax?.minimized ?? false)
            fields["frontmost_app"] = .bool(window.pid == frontmost)
            out.append(.object(fields))
        }
        return ["windows": .array(out)]
    }

    /// Resolves `window_id`, refusing hard-blocked apps on every command.
    func target(_ args: Args, needsAccessibility: Bool = true) throws -> Target {
        let id = try args.windowId()
        guard let info = Windows.info(id), info.pid != getpid() else {
            throw HelperError(.noSuchWindow, "there is no window \(id) any more; call list_windows")
        }
        let identity = Apps.identity(info.pid, ownerName: info.ownerName)
        if let reason = Policy.hardBlock(identity, pid: info.pid, kleinPids: kleinPids) {
            snapshots[id] = nil
            throw HelperError(.appBlocked, "\(identity.name ?? "that app") is \(Policy.blockText(reason)); Klein never lets an agent use it.")
        }
        if needsAccessibility { try Permissions.requireAccessibility() }
        let app = AX.app(info.pid)
        var window: AXUIElement?
        if Permissions.accessibility {
            requestAccessibilityTree(app, pid: info.pid)
            window = AX.window(app: app, id: id)
        }
        return Target(info: info, identity: identity, app: app, window: window)
    }

    /// Electron and Chromium build their accessibility tree only for assistive apps that ask.
    func requestAccessibilityTree(_ app: AXUIElement, pid: pid_t) {
        guard !accessibilityRequested.contains(pid) else { return }
        accessibilityRequested.insert(pid)
        if AXUIElementSetAttributeValue(app, Attr.manualAccessibility as CFString, kCFBooleanTrue) == .success {
            Thread.sleep(forTimeInterval: 0.3)
        }
    }

    func windowFacts(_ target: Target) -> WindowFacts {
        WindowFacts(
            minimized: target.window.flatMap { AX.bool($0, Attr.minimized) } ?? false,
            appHidden: Apps.isHidden(target.pid),
            onScreen: Windows.onScreenIds().contains(target.id),
            appIsFrontmost: monitor.frontmostPid() == target.pid,
            axWindowFound: target.window != nil,
            eventsDisabled: eventsDisabled.contains(target.pid),
            appSuspended: suspended[target.pid] != nil
        )
    }

    // MARK: - Window state

    static let nodeAttributes = [
        Attr.role, Attr.subrole, Attr.title, Attr.description, Attr.value, Attr.placeholder, Attr.identifier,
        Attr.enabled, Attr.focused, Attr.selected, Attr.expanded, Attr.position, Attr.size, Attr.children, Attr.loaded,
    ]

    /// The elements under `root`, depth first, at most `maxNodes`, leaving out
    /// those in `skipping` (already in another part of the tree). Notes on the
    /// way whether the window is still loading (Settle.swift): a web area that
    /// is not loaded, or a busy or unfinished progress indicator within `visible`.
    func walk(_ root: AXUIElement, maxNodes: Int, skipping: Set<AXUIElement> = [], visible: Rect? = nil) -> Walked {
        var walked = Walked()
        var seen = skipping
        var stack: [(element: AXUIElement, depth: Int)] = [(root, 0)]
        while walked.nodes.count < maxNodes, let next = stack.popLast() {
            // An app whose tree loops back on itself, or lists an element twice, shows it once.
            guard seen.insert(next.element).inserted else { continue }
            let values = AX.many(next.element, Helper.nodeAttributes)
            guard let role = values[Attr.role].flatMap(AX.text) else { continue }
            func text(_ key: String) -> String? { values[key].flatMap(AX.text) }
            var frame: Rect?
            if let origin = AX.point(values[Attr.position]), let size = AX.size(values[Attr.size]) {
                frame = Rect(x: Double(origin.x), y: Double(origin.y), width: Double(size.width), height: Double(size.height))
            }
            let subrole = text(Attr.subrole)
            let secure = subrole == "AXSecureTextField" || role == "AXSecureTextField"
            var node = Node(
                role: role, subrole: subrole, title: text(Attr.title), label: text(Attr.description),
                value: secure ? nil : text(Attr.value), placeholder: text(Attr.placeholder), identifier: text(Attr.identifier),
                enabled: AX.boolValue(values[Attr.enabled]), focused: AX.boolValue(values[Attr.focused]),
                selected: AX.boolValue(values[Attr.selected]), expanded: AX.boolValue(values[Attr.expanded]),
                frame: frame, actions: AX.actions(next.element), depth: next.depth
            )
            if node.isTextInput || ["AXSlider", "AXCheckBox"].contains(role) {
                node.valueSettable = AX.settable(next.element, Attr.value)
            }
            let loaded = AX.boolValue(values[Attr.loaded])
            if !walked.loading, Loading.shows(node, loaded: loaded, visible: visible, maxValue: {
                (AX.value(next.element, Attr.maxValue) as? NSNumber)?.doubleValue
            }) {
                walked.loading = true
            }
            walked.nodes.append(node)
            walked.elements.append(next.element)
            if secure || next.depth >= 40 { continue }
            for child in AX.elementList(values[Attr.children]).reversed() {
                stack.append((child, next.depth + 1))
            }
        }
        walked.truncated = walked.nodes.count >= maxNodes
        return walked
    }

    func windowState(_ args: Args) throws -> JSON {
        let includeTree = try args.bool("include_tree") ?? true
        let includeScreenshot = try args.bool("include_screenshot") ?? true
        let query = try args.string("query", maxLength: 200)
        let maxNodes = try args.int("max_nodes", min: 1, max: 2000) ?? 400
        let wantsDiff = try args.bool("diff") ?? true
        // The rev this chat last read whole or as a diff: one helper serves every chat, so a diff is only from that.
        let sinceRev = try args.int("since_rev", min: 1, max: Int(Int32.max))
        let settle = try args.bool("settle") ?? true
        let target = try self.target(args, needsAccessibility: includeTree)
        if includeScreenshot { try Permissions.requireScreenRecording() }
        forgetClosedWindows()
        let geometry = target.geometry
        let facts = windowFacts(target)
        var result: [String: JSON] = [
            "window_id": JSON(Int(target.id)),
            "pid": JSON(Int(target.pid)),
            "app_id": JSON(target.identity.bundleId),
            "title": JSON(target.window.flatMap { AX.string($0, Attr.title) } ?? target.info.title),
            "width": JSON(geometry.pixelWidth),
            "height": JSON(geometry.pixelHeight),
            "minimized": .bool(facts.minimized),
            "on_screen": .bool(facts.onScreen),
            "frontmost_app": .bool(facts.appIsFrontmost),
        ]
        if includeTree, target.window == nil {
            throw HelperError(
                .backgroundUnsupported,
                "Klein cannot reach this window through accessibility (it may be on another Space, or still opening). Try again, or call request_handoff."
            )
        }
        // Read the window once the last action has had its effect and it is
        // not halfway through loading (Settle.swift).
        let settled = settle ? self.settled(target, maxNodes: maxNodes) : Settled()
        result["waited_ms"] = JSON(settled.waitedMs)
        let window = target.window
        let walked = settled.walked ?? (includeTree ? window.map { walk($0, maxNodes: maxNodes, visible: target.info.frame) } : nil)
        // Menus, popovers and sheets open over the window (Transient.swift).
        let open = transientWindows(target, inWindow: walked?.nodes ?? [])
        if includeTree, let window, let walked {
            let tree = readTree(
                target, window: window, walked: walked, open: open, query: query, wantsDiff: wantsDiff, sinceRev: sinceRev, maxNodes: maxNodes,
                settleTimedOut: settled.timedOut
            )
            result.merge(tree) { _, new in new }
        }
        if includeScreenshot {
            let image = try Capture.window(target.id, width: geometry.pixelWidth, height: geometry.pixelHeight)
            result["screenshot"] = .string(try Capture.jpeg(image).base64EncodedString())
            result["mime_type"] = "image/jpeg"
        }
        result["transient"] = .array(transientShots(open, geometry: geometry, capture: includeScreenshot))
        return .object(result)
    }

    /// Drops what Klein kept for windows that are gone, ids and all.
    func forgetClosedWindows() {
        guard !snapshots.isEmpty else { return }
        let live = Set(Windows.list([.optionAll, .excludeDesktopElements]).map(\.id))
        snapshots = snapshots.filter { live.contains($0.key) }
    }

    // MARK: - Elements

    /// The element an `element` argument names. Ids hold across calls, so an
    /// id from an older get_window_state of this window still names the same
    /// element while it is in the latest one; once it is gone, it is stale.
    func element(_ args: Args, _ target: Target) throws -> AXUIElement? {
        guard let id = try args.element() else { return nil }
        guard let snapshot = snapshots[target.id] else {
            throw HelperError(.staleElement, "there are no element ids for this window yet; call get_window_state first")
        }
        let rev = try args.int("rev")
        if let rev, !snapshot.revs.contains(rev) {
            throw HelperError(
                .staleElement,
                "rev \(rev) is not a get_window_state of this window (or is too old); its latest is rev \(snapshot.rev)"
            )
        }
        guard let element = snapshot.elements[id] else {
            if let rev, rev != snapshot.rev {
                throw HelperError(.staleElement, "e\(id) from rev \(rev) is no longer in the window (latest rev \(snapshot.rev)); call get_window_state again")
            }
            throw HelperError(.staleElement, "there is no element e\(id) in the latest get_window_state (rev \(snapshot.rev))")
        }
        return element
    }

    func facts(_ element: AXUIElement, _ target: Target, focused: AXUIElement?) -> ElementFacts? {
        guard let role = AX.string(element, Attr.role) else { return nil }
        return ElementFacts(
            role: role,
            subrole: AX.string(element, Attr.subrole),
            actions: AX.actions(element),
            enabled: AX.bool(element, Attr.enabled) ?? true,
            // An id from this window's latest get_window_state counts as in it: an open menu's
            // items belong to the app, not the window, but the agent read them with this window.
            inTargetWindow: (target.window.map { AX.belongs(element, to: $0, id: target.id) } ?? false)
                || snapshots[target.id]?.elements.values.contains { CFEqual($0, element) } == true,
            focusSettable: AX.settable(element, Attr.focused),
            selectedSettable: AX.settable(element, Attr.selected),
            valueSettable: AX.settable(element, Attr.value),
            selectedTextSettable: AX.settable(element, Attr.selectedText),
            inWebArea: AX.hasAncestor(element, role: "AXWebArea"),
            isFocused: focused.map { CFEqual($0, element) } ?? false
        )
    }

    func focusedElement(_ target: Target) -> AXUIElement? {
        AX.element(target.app, Attr.focusedElement)
    }

    func focusedWindowIsTarget(_ target: Target) -> Bool {
        AX.element(target.app, Attr.focusedWindow).flatMap(AX.windowId) == target.id
    }

    func point(of element: AXUIElement) -> CGPoint? {
        AX.frame(element).map { CGPoint(x: $0.midX, y: $0.midY) }
    }

    /// The global point under screenshot pixel (x, y).
    func point(_ args: Args, _ target: Target) throws -> CGPoint {
        guard let x = try args.double("x"), let y = try args.double("y") else {
            throw HelperError.invalid("pass an element id from get_window_state, or x and y in the window's screenshot")
        }
        let point = try target.geometry.screenPoint(x: x, y: y)
        return CGPoint(x: point.x, y: point.y)
    }

    // MARK: - Acting

    /// The error for a request Klein's Stop ended before anything reached the app.
    func stopped(_ target: Target) -> HelperError {
        HelperError(.failed, "stopped before \(target.name) got anything")
    }

    /// Before acting on the app the user has in front, waits until they have
    /// paused: no key, click, drag or wheel scroll for UserPause.quiet seconds
    /// (moving the mouse is not working). Once per request; Stop ends the wait.
    func waitForUserPause(_ target: Target) throws {
        try waitForUserPause(pid: target.pid, name: target.name)
    }

    /// The same for an app by process (launch_app opening something in the app in front).
    func waitForUserPause(pid: pid_t, name: String) throws {
        guard !waitedForUser else { return }
        waitedForUser = true
        guard UserPause.needed(WindowFacts(appIsFrontmost: monitor.frontmostPid() == pid)) else { return }
        let start = Date()
        while true {
            if cancellation.isCancelled { throw HelperError(.failed, "stopped before \(name) got anything") }
            let waited = Date().timeIntervalSince(start)
            switch UserPause.step(idle: monitor.idleSeconds(), waited: waited) {
            case .go:
                if let note = UserPause.note(waited: waited, app: name) { notes.append(note) }
                pausedAt = Date()
                return
            case .giveUp:
                throw UserPause.refusal(app: name)
            case let .wait(seconds):
                Thread.sleep(forTimeInterval: seconds)
            }
        }
    }

    /// The user typed or clicked in the app in front again after Klein waited for them to pause.
    static func userBack(_ name: String) -> HelperError {
        HelperError(
            .backgroundUnsupported,
            "the user started typing or clicking in \(name) again, so Klein held back; try again in a moment or call request_handoff."
        )
    }

    /// Says in the result which app came forward, giving the focus back to the
    /// app the user had in front when the change says to.
    func noteFocusChange(_ change: FocusChange, after: ForegroundSample, targetName: String) {
        var returned = false
        if let back = change.restoreFocusTo {
            returned = back == after.frontmostPid || monitor.giveFocusBack(to: back)
        }
        let name = change.isTarget
            ? targetName
            : change.pid.flatMap { pid in onMain { NSRunningApplication(processIdentifier: pid)?.localizedName } } ?? "Another app"
        notes.append(change.note(name: name, returned: returned))
    }

    /// Runs an action: waits for the user to pause when the app is in front,
    /// then watches the frontmost app around it. An app that came forward
    /// while the user pressed no key and clicked nothing gets the focus handed
    /// back; either way the result's note says so. A request Klein cancelled
    /// before the action began sends nothing; once it has begun, the
    /// after-check always runs, cancelled or not.
    func guarded<T>(_ target: Target, _ body: () throws -> T) throws -> T {
        if cancellation.isCancelled { throw stopped(target) }
        try waitForUserPause(target)
        // The user sees where the action lands before it does.
        if let cursorAt { AgentCursor.shared.move(to: cursorAt, windowId: target.id, frame: target.info.frame) }
        // The glide takes a moment: Stop, or the user typing or clicking again, still ends it here.
        if cancellation.isCancelled { throw stopped(target) }
        if let pausedAt, monitor.userInput(since: pausedAt) { throw Self.userBack(target.name) }
        let start = Date()
        let before = monitor.sample()
        let outcome = Result(catching: body)
        lastActionAt[target.pid] = Date()
        Thread.sleep(forTimeInterval: settle)
        let after = monitor.sample()
        if let change = ForegroundCheck.focusChange(
            before: before, after: after, targetPid: target.pid,
            activatedPids: monitor.activations(since: start), userInput: monitor.userInput(since: start)
        ) {
            noteFocusChange(change, after: after, targetName: target.name)
        }
        return try outcome.get()
    }

    /// What the window looks like to Klein, to tell whether events did anything.
    func fingerprint(_ target: Target) -> Fingerprint {
        var print = Fingerprint()
        if let focused = focusedElement(target) {
            let frame = AX.frame(focused).map { "\(Int($0.x)),\(Int($0.y)),\(Int($0.width)),\(Int($0.height))" } ?? ""
            print.focused = "\(AX.string(focused, Attr.role) ?? "?")@\(frame)"
            print.value = AX.readableValue(focused).map { String($0.prefix(20_000)) }
            print.selection = AX.range(AX.value(focused, Attr.selectedTextRange)).map { "\($0.location):\($0.length)" }
        }
        print.title = target.window.flatMap { AX.string($0, Attr.title) }
        if Permissions.screenRecording {
            let small = ShotGeometry(frame: target.info.frame, maxWidth: 320, maxHeight: 200)
            if let image = try? Capture.window(target.id, width: small.pixelWidth, height: small.pixelHeight) {
                print.image = Capture.fingerprint(image)
            }
        }
        return print
    }

    /// Makes the target the app's main window, so the keys Klein posts go to
    /// it: AXMain within the app, and AXRaise too when the app is the one in
    /// front (otherwise the user would see keys land in a window behind).
    /// Returns whether the app's focused window is the target now.
    @discardableResult
    func makeMain(_ target: Target) throws -> Bool {
        guard let window = target.window else { return false }
        try guarded(target) {
            if monitor.frontmostPid() == target.pid {
                _ = AXUIElementPerformAction(window, "AXRaise" as CFString) // klein-allow: keys need the target to be the main window
            }
            _ = AXUIElementSetAttributeValue(window, "AXMain" as CFString, kCFBooleanTrue) // klein-allow: keys need the main window
        }
        return focusedWindowIsTarget(target)
    }

    /// A plan whose keys need the target to be the app's focused window:
    /// makes it main, then routes again with fresh facts (`route`). Keys still
    /// going elsewhere afterwards are refused with a hint to call focus_window.
    func afterMain(_ plan: Plan, _ target: Target, _ route: () throws -> Plan) throws -> Plan {
        guard case .mainThenEvents = plan else { return plan }
        try makeMain(target)
        let next = try route()
        if case .mainThenEvents = next { return Routes.mainRefusal }
        return next
    }

    /// Performs an AX action. Opening a menu (Show Menu, pressing a pop-up
    /// button) can hold the app's answer until the menu closes, so a timeout
    /// there means the menu is open, not that the app is stuck.
    func perform(_ element: AXUIElement, _ action: String) throws {
        let opensMenu = action == "AXShowMenu"
            || (Routes.menuRoles.contains(AX.string(element, Attr.role) ?? "") && ["AXPress", "AXPick", "AXConfirm", "AXOpen"].contains(action))
        guard opensMenu else { return try AX.perform(element, action) }
        AX.limited(element, 0.5)
        do {
            try AX.perform(element, action)
        } catch let error as HelperError where error.code == .timeout {
            // Still open: the menu's own run loop is answering for the app.
        }
        notes.append("If a menu opened, get_window_state lists its items: press one by id, or press Escape to close it.")
    }

    /// Runs a plan whose AX steps need nothing but the element. `events` posts
    /// the plan's events; with `verify`, an unchanged window means the app
    /// ignored them (not for right clicks: a context menu is a window of its own).
    func execute(
        _ plan: Plan, _ target: Target, element: AXUIElement?, what: String, verify: Bool = true,
        events: () throws -> Void
    ) throws -> JSON {
        switch plan {
        case let .refuse(code, message):
            throw refusal(code, message, target)
        case let .axAction(action):
            guard let element else { throw HelperError(.failed, "no element to \(Tree.actionName(action))") }
            try guarded(target) { try perform(element, action) }
            return ["route": "accessibility", "action": .string(Tree.actionName(action))]
        case .axFocus:
            guard let element else { throw HelperError(.failed, "no element to focus") }
            if AX.bool(element, Attr.focused) != true {
                try guarded(target) { try AX.set(element, Attr.focused, kCFBooleanTrue) }
            }
            return ["route": "accessibility", "action": "focus"]
        case .axSelect:
            guard let element else { throw HelperError(.failed, "no element to select") }
            try guarded(target) { try AX.set(element, Attr.selected, kCFBooleanTrue) }
            return ["route": "accessibility", "action": "select"]
        case .events:
            let before = fingerprint(target)
            try guarded(target) { try events() }
            if verify, Effect.eventsIgnored(before: before, after: fingerprint(target)) {
                throw Effect.ignoredRefusal(what)
            }
            return ["route": "events"]
        case .axSetValue, .axInsertText, .axScrollBar, .mainThenEvents, .pasteMenuItem:
            throw HelperError(.failed, "Klein has no way to \(what) with \(plan)")
        }
    }

    func modifiers(_ args: Args) throws -> Modifiers {
        try Keys.modifiers(try args.string("modifiers", maxLength: 64) ?? "")
    }

    func click(_ args: Args) throws -> JSON {
        let target = try self.target(args)
        // Focus and routing are read after the user pauses, so what they did meanwhile counts.
        try waitForUserPause(target)
        let buttonName = try args.string("button", maxLength: 16) ?? "left"
        guard let button = MouseButton(rawValue: buttonName) else { throw HelperError.invalid("button must be left, right or middle") }
        let count = try args.int("count", min: 1, max: 3) ?? 1
        let modifiers = try self.modifiers(args)
        let holdMs = try args.int("hold_ms", min: 0, max: 5000) ?? 0
        var element = try self.element(args, target)
        let byId = element != nil
        var eventPoint: CGPoint?
        if let element {
            eventPoint = point(of: element)
        } else {
            let point = try self.point(args, target)
            eventPoint = point
            element = AX.hitTest(app: target.app, at: point)
        }
        let elementFacts = element.flatMap { facts($0, target, focused: focusedElement(target)) }
        if byId, elementFacts == nil { throw HelperError(.staleElement, "that element is gone; call get_window_state again") }
        cursorAt = eventPoint
        let plan = Routes.click(
            element: elementFacts, byId: byId, button: button, count: count, facts: windowFacts(target),
            posted: !modifiers.isEmpty || holdMs > 0
        )
        var result = try execute(plan, target, element: element, what: "click", verify: button == .left) {
            guard let point = eventPoint else { throw HelperError(.failed, "that element has no position to click") }
            let events = try Input.clickEvents(windowId: target.id, frame: target.info.frame, at: point, button: button, count: count, modifiers: modifiers)
            Input.post(events, to: target.pid, hold: useconds_t(holdMs) * 1000, stop: { self.cancellation.isCancelled })
        }
        AgentCursor.shared.click()
        if button == .right, case .events = plan, case var .object(fields) = result {
            fields["note"] = "A context menu may be open: get_window_state lists its items; press one by id, or press Escape to close it."
            result = .object(fields)
        }
        return result
    }

    /// One end of a drag: an element's centre (`elementKey`, with the shared
    /// `rev`) or a point in the screenshot (`xKey`, `yKey`).
    func dragEnd(_ args: Args, _ target: Target, elementKey: String, xKey: String, yKey: String) throws -> (point: CGPoint, facts: ElementFacts?) {
        if let id = args.values[elementKey], !id.isNull {
            var values: [String: JSON] = ["window_id": args.values["window_id"] ?? .null, "element": id]
            if let rev = args.values["rev"] { values["rev"] = rev }
            guard let element = try self.element(Args(values), target), let elementFacts = facts(element, target, focused: nil) else {
                throw HelperError(.staleElement, "that element is gone; call get_window_state again")
            }
            guard let point = point(of: element) else { throw HelperError(.failed, "\(elementKey) has no position to drag from or to") }
            return (point, elementFacts)
        }
        guard let x = try args.double(xKey), let y = try args.double(yKey) else {
            throw HelperError.invalid("drag needs \(xKey) and \(yKey) in the window's screenshot, or \(elementKey)")
        }
        let point = try target.geometry.screenPoint(x: x, y: y)
        return (CGPoint(x: point.x, y: point.y), nil)
    }

    /// A left-button drag as posted events: press, about 300 ms of movement, release.
    func drag(_ args: Args) throws -> JSON {
        let target = try self.target(args)
        // Focus and routing are read after the user pauses, so what they did meanwhile counts.
        try waitForUserPause(target)
        let modifiers = try self.modifiers(args)
        let holdMs = try args.int("hold_ms", min: 0, max: 5000) ?? 0
        let from = try dragEnd(args, target, elementKey: "from_element", xKey: "from_x", yKey: "from_y")
        let to = try dragEnd(args, target, elementKey: "to_element", xKey: "to_x", yKey: "to_y")
        let plan = Routes.drag(from: from.facts, to: to.facts, facts: windowFacts(target))
        if case let .refuse(code, message) = plan { throw refusal(code, message, target) }
        let events = try Input.dragEvents(windowId: target.id, frame: target.info.frame, from: from.point, to: to.point, steps: 12, modifiers: modifiers)
        // A drop can change nothing on screen (back where it started), so an unchanged window is reported, not refused.
        let before = fingerprint(target)
        cursorAt = from.point
        try guarded(target) {
            let path = [from.point, to.point]
            DispatchQueue.global().async {
                AgentCursor.shared.drag(along: path, windowId: target.id, frame: target.info.frame, duration: 0.3 + Double(holdMs) / 1000)
            }
            _ = Input.post(events, to: target.pid, gap: 25_000, hold: useconds_t(holdMs) * 1000, stop: { self.cancellation.isCancelled })
        }
        let after = fingerprint(target)
        var result: [String: JSON] = ["route": "events"]
        if before.image != nil, after.image != nil { result["changed"] = .bool(before != after) }
        return .object(result)
    }

    /// Selects all of a field's text, so the next AXSelectedText write replaces it.
    func selectAllText(_ field: AXUIElement) throws {
        let length = (AX.value(field, Attr.numberOfCharacters) as? NSNumber)?.intValue ?? AX.readableValue(field)?.utf16.count ?? 0
        var range = CFRange(location: 0, length: length)
        guard let value = AXValueCreate(.cfRange, &range) else { throw HelperError(.failed, "could not select the field's text") }
        try AX.set(field, Attr.selectedTextRange, value)
    }

    /// Reads a field back after an AX write. Returns whether it could be read.
    @discardableResult
    func verifyWrite(_ field: AXUIElement, text: String, replace: Bool, before: String?) throws -> Bool {
        let after = AX.readableValue(field)
        guard Effect.writeLanded(text: text, replace: replace, before: before, after: after) else {
            throw HelperError(
                .failed,
                "the field did not take the text: it reads back differently. The app may have rejected or reformatted it; check with get_window_state."
            )
        }
        return after != nil
    }

    /// Writes text through AX (AXValue, or an AXSelectedText insertion) and reads it back.
    func writeText(_ plan: Plan, _ target: Target, field: AXUIElement, text: String) throws -> JSON? {
        let before = AX.readableValue(field)
        switch plan {
        case .axSetValue:
            try guarded(target) { try AX.set(field, Attr.value, text as CFString) }
            let verified = try verifyWrite(field, text: text, replace: true, before: before)
            return ["route": "accessibility", "verified": .bool(verified)]
        case let .axInsertText(selectAll):
            try guarded(target) {
                if selectAll { try selectAllText(field) }
                try AX.set(field, Attr.selectedText, text as CFString)
            }
            let verified = try verifyWrite(field, text: text, replace: selectAll, before: selectAll ? nil : before)
            return ["route": "accessibility", "verified": .bool(verified)]
        default:
            return nil
        }
    }

    func layouts() throws -> (layout: KeyLayout, shortcuts: KeyLayout) {
        guard let layouts = KeyboardLayouts.current() else { throw HelperError(.failed, "Klein could not read the keyboard layout") }
        return layouts
    }

    func typeText(_ args: Args) throws -> JSON {
        let target = try self.target(args)
        // Focus and routing are read after the user pauses, so what they did meanwhile counts.
        try waitForUserPause(target)
        let text = try args.requiredString("text", maxLength: 10_000)
        let replace = try args.bool("replace") ?? false
        let named = try element(args, target)
        var field: AXUIElement?
        func route() throws -> Plan {
            let focused = focusedElement(target)
            field = named
            if field == nil, let focused, let window = target.window, AX.belongs(focused, to: window, id: target.id) { field = focused }
            let fieldFacts = field.flatMap { facts($0, target, focused: focused) }
            if named != nil, fieldFacts == nil { throw HelperError(.staleElement, "that element is gone; call get_window_state again") }
            return Routes.type(element: fieldFacts, replace: replace, facts: windowFacts(target), focusedWindowIsTarget: focusedWindowIsTarget(target))
        }
        let plan = try afterMain(try route(), target, route)
        cursorAt = field.flatMap(point(of:))
        if let field, let result = try writeText(plan, target, field: field, text: text) { return result }
        guard case .events = plan, let field else {
            return try execute(plan, target, element: field, what: "typing") {}
        }
        var events: [CGEvent] = []
        if replace {
            let layouts = try self.layouts()
            events += try Input.keyEvents(try Keys.parse("cmd+a", layout: layouts.layout, shortcutLayout: layouts.shortcuts))
        }
        events += try Input.textEvents(text)
        let before = AX.readableValue(field)
        try typeKeys(events, into: target)
        let after = AX.readableValue(field)
        if let before, let after, before == after, !text.isEmpty { throw Effect.ignoredRefusal("typing") }
        return ["route": "events", "verified": .bool(after != nil)]
    }

    /// Posts typed keys to the target. A Stop ends them between keys;
    /// guarded still checks the user's seat afterwards, and then this fails.
    func typeKeys(_ events: [CGEvent], into target: Target) throws {
        let posted = try guarded(target) { Input.post(events, to: target.pid, stop: { self.cancellation.isCancelled }) }
        if posted < events.count {
            throw HelperError(.failed, "stopped partway through the text: \(posted / 2) of \(events.count / 2) key presses went to \(target.name)")
        }
    }

    func pressKey(_ args: Args) throws -> JSON {
        let target = try self.target(args)
        // Focus and routing are read after the user pauses, so what they did meanwhile counts.
        try waitForUserPause(target)
        let keys = try args.requiredString("keys", maxLength: 64)
        let layouts = try self.layouts()
        let combo = try Keys.parse(keys, layout: layouts.layout, shortcutLayout: layouts.shortcuts)
        let named = try element(args, target)
        func route() throws -> Plan {
            let focused = focusedElement(target)
            let namedFacts = named.flatMap { facts($0, target, focused: focused) }
            if named != nil, namedFacts == nil { throw HelperError(.staleElement, "that element is gone; call get_window_state again") }
            let focusedFacts = focused.flatMap { facts($0, target, focused: focused) }
            return Routes.key(
                combo, element: namedFacts, focused: focusedFacts, facts: windowFacts(target), focusedWindowIsTarget: focusedWindowIsTarget(target)
            )
        }
        let plan = try afterMain(try route(), target, route)
        cursorAt = (named ?? focusedElement(target)).flatMap(point(of:))
        return try execute(plan, target, element: named, what: "keys") {
            Input.post(try Input.keyEvents(combo), to: target.pid)
        }
    }

    /// How far one page moves a scroll bar's 0...1 AXValue: about 90% of what
    /// the scroll area shows, measured against its content.
    func pageFraction(_ area: AXUIElement?, vertical: Bool) -> Double {
        guard let area, let frame = AX.frame(area) else { return 0.25 }
        let visible = vertical ? frame.height : frame.width
        let content = AX.elements(area, Attr.children)
            .filter { AX.string($0, Attr.role) != "AXScrollBar" }
            .compactMap { AX.frame($0) }
            .map { vertical ? $0.height : $0.width }
            .max() ?? 0
        guard content > visible, visible > 0 else { return 0.25 }
        return min(1, 0.9 * visible / (content - visible))
    }

    func scroll(_ args: Args) throws -> JSON {
        let target = try self.target(args)
        // Focus and routing are read after the user pauses, so what they did meanwhile counts.
        try waitForUserPause(target)
        let dx = try args.int("dx", min: -50, max: 50) ?? 0
        let dy = try args.int("dy", min: -50, max: 50) ?? 0
        guard dx != 0 || dy != 0 else { throw HelperError.invalid("scroll needs dx or dy") }
        let unit = try args.string("unit", maxLength: 8) ?? "line"
        guard unit == "line" || unit == "page" else { throw HelperError.invalid("unit must be line or page") }
        var element = try self.element(args, target)
        let byId = element != nil
        let eventPoint: CGPoint?
        if let element {
            eventPoint = point(of: element)
        } else {
            let point = try self.point(args, target)
            eventPoint = point
            element = AX.hitTest(app: target.app, at: point)
        }
        let elementFacts = element.flatMap { facts($0, target, focused: focusedElement(target)) }
        if byId, elementFacts == nil { throw HelperError(.staleElement, "that element is gone; call get_window_state again") }
        cursorAt = eventPoint
        let scrollArea = element.flatMap { AX.ancestor($0, role: "AXScrollArea") }
        let bar = scrollArea.flatMap { AX.element($0, dy != 0 ? Attr.verticalScrollBar : Attr.horizontalScrollBar) }
        let plan = Routes.scroll(element: byId ? elementFacts : nil, facts: windowFacts(target), hasScrollBar: bar != nil)
        if case .axScrollBar = plan {
            guard let bar, let current = (AX.value(bar, Attr.value) as? NSNumber)?.doubleValue else {
                throw HelperError(.failed, "the scroll bar has no position Klein can read")
            }
            let step = unit == "page" ? pageFraction(scrollArea, vertical: dy != 0) : 0.05
            let next = min(1, max(0, current + Double(dy != 0 ? dy : dx) * step))
            try guarded(target) { try AX.set(bar, Attr.value, NSNumber(value: next)) }
            return ["route": "accessibility", "position": JSON(next)]
        }
        guard case .events = plan else {
            return try execute(plan, target, element: element, what: "scroll") {}
        }
        guard let point = eventPoint else { throw HelperError(.failed, "that element has no position to scroll at") }
        let events: [CGEvent]
        if unit == "page" {
            // A page is about 90% of what the scroll area (or the window) shows, sent as pixel deltas.
            let area = scrollArea.flatMap { AX.frame($0) } ?? target.info.frame
            events = try Input.pixelScrollEvents(
                windowId: target.id, at: point, dx: Int(Double(dx) * area.width * 0.9), dy: Int(Double(dy) * area.height * 0.9)
            )
        } else {
            events = [try Input.scrollEvent(windowId: target.id, at: point, dx: dx, dy: dy)]
        }
        // Scrolling at the end of a page changes nothing, so an unchanged window is reported, not refused.
        let before = fingerprint(target)
        try guarded(target) { _ = Input.post(events, to: target.pid) }
        let after = fingerprint(target)
        var result: [String: JSON] = ["route": "events"]
        if before.image != nil, after.image != nil { result["changed"] = .bool(before != after) }
        return .object(result)
    }

    func setValue(_ args: Args) throws -> JSON {
        let target = try self.target(args)
        // Focus and routing are read after the user pauses, so what they did meanwhile counts.
        try waitForUserPause(target)
        guard let element = try self.element(args, target) else { throw HelperError.invalid("set_value needs an element id from get_window_state") }
        guard let raw = args.values["value"], !raw.isNull else { throw HelperError.invalid("set_value needs a value") }
        guard let elementFacts = facts(element, target, focused: focusedElement(target)) else {
            throw HelperError(.staleElement, "that element is gone; call get_window_state again")
        }
        let plan = Routes.setValue(element: elementFacts, facts: windowFacts(target))
        cursorAt = point(of: element)
        let text: String
        switch raw {
        case let .string(value): text = value
        case let .number(value): text = raw.int.map(String.init) ?? "\(value)"
        case let .bool(value): text = value ? "1" : "0"
        default: throw HelperError.invalid("value must be a string, a number or true/false")
        }
        guard text.count <= 10_000 else { throw HelperError.invalid("value is longer than 10000 characters") }
        if case .axSetValue = plan, let current = AX.value(element, Attr.value),
           CFGetTypeID(current) == CFNumberGetTypeID() || CFGetTypeID(current) == CFBooleanGetTypeID()
        {
            // Sliders, steppers, checkboxes: a number.
            guard let number = raw.bool.map({ $0 ? 1.0 : 0.0 }) ?? raw.number ?? Double(text) else {
                throw HelperError.invalid("this element takes a number")
            }
            try guarded(target) { try AX.set(element, Attr.value, NSNumber(value: number)) }
            let now = (AX.value(element, Attr.value) as? NSNumber)?.doubleValue
            return ["route": "accessibility", "value": now.map { JSON($0) } ?? .null]
        }
        if let result = try writeText(plan, target, field: element, text: text) { return result }
        return try execute(plan, target, element: element, what: "set a value") {}
    }

    func performAction(_ args: Args) throws -> JSON {
        let target = try self.target(args)
        // Focus and routing are read after the user pauses, so what they did meanwhile counts.
        try waitForUserPause(target)
        guard let element = try self.element(args, target) else { throw HelperError.invalid("perform_action needs an element id from get_window_state") }
        let name = try args.requiredString("action", maxLength: 200)
        guard let elementFacts = facts(element, target, focused: focusedElement(target)) else {
            throw HelperError(.staleElement, "that element is gone; call get_window_state again")
        }
        guard let action = Tree.axAction(for: name, available: elementFacts.actions) else {
            let names = elementFacts.actions.map(Tree.actionName).joined(separator: ", ")
            throw HelperError.invalid("that element has no action \"\(name)\"; it has: \(names.isEmpty ? "none" : names)")
        }
        let plan = Routes.performAction(action, element: elementFacts, facts: windowFacts(target))
        cursorAt = point(of: element)
        return try execute(plan, target, element: element, what: Tree.actionName(action)) {}
    }

    // MARK: - Paste and selection

    /// The app's Paste menu item: the one whose shortcut is Command-V, wherever
    /// the app's menus put it (its title depends on the user's language).
    func pasteMenuItem(_ target: Target) -> AXUIElement? {
        guard let bar = AX.element(target.app, "AXMenuBar") else { return nil }
        var queue: [(element: AXUIElement, depth: Int)] = AX.elements(bar, Attr.children).map { ($0, 0) }
        var visited = 0
        while !queue.isEmpty, visited < 600 {
            let (element, depth) = queue.removeFirst()
            visited += 1
            if AX.string(element, Attr.role) == "AXMenuItem",
               AX.string(element, "AXMenuItemCmdChar")?.uppercased() == "V",
               (AX.value(element, "AXMenuItemCmdModifiers") as? NSNumber)?.intValue == 0,
               AX.bool(element, Attr.enabled) != false
            {
                return element
            }
            // Menu bar item > menu > items, and one level of submenus.
            if depth < 3 { queue += AX.elements(element, Attr.children).map { ($0, depth + 1) } }
        }
        return nil
    }

    /// Whether a paste showed: the field's text changed, or else the window did.
    /// Nil when Klein has no way to tell.
    func pasteLanded(field: AXUIElement?, before: String?, print: Fingerprint, _ target: Target) -> Bool? {
        if let field, let before, let after = AX.readableValue(field) { return after != before }
        let after = fingerprint(target)
        if print.image == nil || after.image == nil { return nil }
        return print != after
    }

    /// Sends Command-V (or presses the Paste menu item) for content already on
    /// the pasteboard. Returns the route that pasted and whether it showed.
    func sendPaste(_ plan: Plan, _ target: Target, field: AXUIElement?) throws -> (route: String, verified: Bool?) {
        let before = field.flatMap(AX.readableValue)
        let print = fingerprint(target)
        func pressMenuItem() throws -> Bool {
            guard let item = pasteMenuItem(target) else { return false }
            try guarded(target) { try AX.perform(item, "AXPress") }
            return true
        }
        switch plan {
        case .events:
            let layouts = try self.layouts()
            let combo = try Keys.parse("cmd+v", layout: layouts.layout, shortcutLayout: layouts.shortcuts)
            try guarded(target) { _ = Input.post(try Input.keyEvents(combo), to: target.pid) }
            let landed = pasteLanded(field: field, before: before, print: print, target)
            // Some apps ignore key equivalents while in the background; their Paste menu item does the same through accessibility.
            if landed == false, focusedWindowIsTarget(target), try pressMenuItem() {
                return ("accessibility", pasteLanded(field: field, before: before, print: print, target))
            }
            return ("events", landed)
        case .pasteMenuItem:
            guard try pressMenuItem() else {
                throw HelperError(
                    .backgroundUnsupported,
                    "Klein cannot send keys to this window and found no Paste menu item in the app. Use type_text, or call request_handoff."
                )
            }
            return ("accessibility", pasteLanded(field: field, before: before, print: print, target))
        default:
            throw HelperError(.failed, "Klein has no way to paste with \(plan)")
        }
    }

    /// paste: puts text (plain, Markdown as rich text, or HTML) on the
    /// clipboard, pastes it into the field, and puts the user's clipboard back.
    func paste(_ args: Args) throws -> JSON {
        let target = try self.target(args)
        // Focus and routing are read after the user pauses, so what they did meanwhile counts.
        try waitForUserPause(target)
        let text = try args.requiredString("text", maxLength: 100_000)
        guard let format = PasteFormat(rawValue: try args.string("format", maxLength: 8) ?? "text") else {
            throw HelperError.invalid("format must be text, md or html")
        }
        let content = try Pasteboard.content(text, format: format)
        let named = try element(args, target)
        var field: AXUIElement?
        func route() throws -> Plan {
            let focused = focusedElement(target)
            field = named
            if field == nil, let focused, let window = target.window, AX.belongs(focused, to: window, id: target.id) { field = focused }
            let fieldFacts = field.flatMap { facts($0, target, focused: focused) }
            if named != nil, fieldFacts == nil { throw HelperError(.staleElement, "that element is gone; call get_window_state again") }
            return Routes.paste(element: fieldFacts, facts: windowFacts(target), focusedWindowIsTarget: focusedWindowIsTarget(target))
        }
        var plan = try route()
        if case let .refuse(code, message) = plan { throw refusal(code, message, target) }
        cursorAt = field.flatMap(point(of:))
        if cancellation.isCancelled { throw stopped(target) }
        if let named, AX.bool(named, Attr.focused) != true {
            if AX.settable(named, Attr.focused) { try guarded(target) { try AX.set(named, Attr.focused, kCFBooleanTrue) } }
            // Cmd-V and Edit > Paste go to whatever has the focus: never paste into another field than the one named.
            guard let now = focusedElement(target), CFEqual(now, named) else {
                throw HelperError(
                    .backgroundUnsupported,
                    "that field did not take the focus, so a paste would land in another one. Click it first, then paste, or use type_text."
                )
            }
            plan = try route()
        }
        plan = try afterMain(plan, target, route)
        if case let .refuse(code, message) = plan { throw refusal(code, message, target) }
        guard let saved = Pasteboard.snapshot() else {
            throw HelperError(
                .backgroundUnsupported,
                "Klein could not save everything on the user's clipboard (an app promised data it did not hand over), so it will not borrow it. Use type_text instead."
            )
        }
        let ours = Pasteboard.write(content)
        let outcome = Result { try sendPaste(plan, target, field: field) }
        // Apps read the pasteboard as they paste, sometimes a moment after the key.
        Thread.sleep(forTimeInterval: max(0, 0.35 - settle))
        let restored = Pasteboard.restore(saved, ifStill: ours)
        if !restored {
            notes.append("Something else wrote the clipboard during the paste (the user may have copied), so Klein left it as it is.")
        }
        let sent = try outcome.get()
        if sent.verified == false { throw Effect.ignoredRefusal("paste") }
        var result: [String: JSON] = ["route": .string(sent.route), "restored": .bool(restored)]
        if let verified = sent.verified { result["verified"] = .bool(verified) }
        return .object(result)
    }

    /// select_text: selects `text` in the element (or puts the caret before or after it).
    func selectText(_ args: Args) throws -> JSON {
        let target = try self.target(args)
        // Focus and routing are read after the user pauses, so what they did meanwhile counts.
        try waitForUserPause(target)
        guard let element = try self.element(args, target) else { throw HelperError.invalid("select_text needs an element id from get_window_state") }
        let text = try args.requiredString("text", maxLength: 10_000)
        let prefix = try args.string("prefix", maxLength: 10_000)
        let suffix = try args.string("suffix", maxLength: 10_000)
        guard let kind = TextSelection.Kind(rawValue: try args.string("selection_type", maxLength: 16) ?? "text") else {
            throw HelperError.invalid("selection_type must be text, cursor_before or cursor_after")
        }
        guard let elementFacts = facts(element, target, focused: focusedElement(target)) else {
            throw HelperError(.staleElement, "that element is gone; call get_window_state again")
        }
        if case let .refuse(code, message)? = Routes.selectTextRefusal(
            element: elementFacts, facts: windowFacts(target), rangeSettable: AX.settable(element, Attr.selectedTextRange)
        ) {
            throw refusal(code, message, target)
        }
        guard let value = AX.readableValue(element), let match = TextSelection.find(text, in: value, prefix: prefix, suffix: suffix) else {
            throw HelperError(.failed, "that text is not in the element")
        }
        let range = TextSelection.selection(match, kind: kind)
        cursorAt = point(of: element)
        var cfRange = CFRange(location: range.location, length: range.length)
        guard let axRange = AXValueCreate(.cfRange, &cfRange) else { throw HelperError(.failed, "could not make the selection range") }
        try guarded(target) { try AX.set(element, Attr.selectedTextRange, axRange) }
        return ["route": "accessibility", "range": [JSON(range.location), JSON(range.length)]]
    }

    // MARK: - Windows

    /// focus_window: the agent's escape hatch for an app that only works in
    /// front. Unhides and activates the app and raises the window as its main
    /// one. The only action that changes what the user has in front on
    /// purpose, so nothing gives the focus back afterwards.
    func focusWindow(_ args: Args) throws -> JSON {
        let target = try self.target(args)
        // Focus and routing are read after the user pauses, so what they did meanwhile counts.
        try waitForUserPause(target)
        if case let .refuse(code, message)? = Routes.suspended(windowFacts(target)) { throw refusal(code, message, target) }
        guard let window = target.window else {
            throw HelperError(
                .backgroundUnsupported,
                "Klein cannot reach this window through accessibility (it may be on another Space, or still opening). Try again, or call request_handoff."
            )
        }
        if cancellation.isCancelled { throw stopped(target) }
        onMain {
            guard let app = NSRunningApplication(processIdentifier: target.pid) else { return }
            if app.isHidden { app.unhide() } // klein-allow: focus_window, the agent asked for the window in front
            _ = app.activate() // klein-allow: focus_window, the agent asked for the window in front
        }
        if AX.bool(window, Attr.minimized) == true { try? AX.set(window, Attr.minimized, kCFBooleanFalse) }
        _ = AXUIElementSetAttributeValue(target.app, "AXFrontmost" as CFString, kCFBooleanTrue) // klein-allow: focus_window
        _ = AXUIElementPerformAction(window, "AXRaise" as CFString) // klein-allow: focus_window
        _ = AXUIElementSetAttributeValue(window, "AXMain" as CFString, kCFBooleanTrue) // klein-allow: focus_window
        lastActionAt[target.pid] = Date()
        let deadline = Date().addingTimeInterval(1)
        var activated = monitor.frontmostPid() == target.pid
        while !activated, Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
            activated = monitor.frontmostPid() == target.pid
        }
        return ["route": "accessibility", "activated": .bool(activated)]
    }

    func closeWindow(_ args: Args) throws -> JSON {
        let target = try self.target(args)
        // Focus and routing are read after the user pauses, so what they did meanwhile counts.
        try waitForUserPause(target)
        if case let .refuse(code, message)? = Routes.suspended(windowFacts(target)) { throw refusal(code, message, target) }
        guard let window = target.window, let button = AX.element(window, Attr.closeButton) else {
            throw HelperError(.backgroundUnsupported, "this window has no close button Klein can press. Call request_handoff.")
        }
        cursorAt = point(of: button)
        try guarded(target) { try AX.perform(button, "AXPress") }
        let closed = Windows.info(target.id) == nil
        if closed {
            snapshots[target.id] = nil
            AgentCursor.shared.hide()
        }
        return ["route": "accessibility", "closed": .bool(closed)]
    }
}
