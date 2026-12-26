// Menus, popovers, sheets and panels an app opens over a window. macOS draws
// each in a window of its own, so the target window's screenshot (one window
// alone, Capture.swift) never shows them, and a context menu is not in the
// window's accessibility tree either: it hangs off the app element. Without
// them the agent opens a menu, sees nothing change, and opens it again.
//
// get_window_state finds them two ways:
//
// - In the window server's list: the app's on-screen windows other than the
//   target that are popup menus (anywhere), or that overlap the target and
//   are either above the normal window level or in front of it at that level,
//   leaving out the app's other ordinary windows (AXStandardWindow), the menu
//   bar, status items and tooltips. Each comes back in `transient` with its
//   own screenshot and its frame in the target's screenshot pixels (which may
//   be negative or past the edges: a menu hangs over the window's side), in
//   drawing order, the frontmost last.
// - In Accessibility: the app's AXMenu children (open context and pop-up
//   menus) and the AX windows behind those panels. Their elements follow the
//   window's own in the tree, under a header line such as
//   "menu (open) @412,80,220,164", with ids like any other element, so the
//   agent picks a menu item by id (AXPress) or closes the menu with Escape.
//   Sheets and popovers that AX lists inside the window are in its own tree already.

import ApplicationServices
import CoreGraphics
import Foundation
import KleinComputerCore

/// One of the app's windows open over the target.
struct TransientWindow {
    let info: WindowInfo
    /// "menu", "popover", "sheet" or "window".
    let kind: String
}

/// The root of a menu's or panel's accessibility subtree, outside the window's own.
struct TransientTree {
    let kind: String
    let frame: Rect?
    let root: AXUIElement
}

extension Helper {
    /// At most this many transient windows are reported: the frontmost ones.
    static let transientLimit = 6
    /// Each one's subtree is cut at this many elements (an app's whole menu bar is thousands).
    static let transientNodes = 300

    /// Window levels that are never UI opened over a window.
    static let ignoredLevels: Set<Int> = Set(
        [CGWindowLevelKey.mainMenuWindow, .statusWindow, .dockWindow, .helpWindow, .cursorWindow, .desktopWindow,
         .desktopIconWindow, .backstopMenu, .screenSaverWindow, .assistiveTechHighWindow]
            .map { Int(CGWindowLevelForKey($0)) }
    )

    /// The app's windows open over `target`, in drawing order (frontmost last).
    /// `inWindow` is the window's own tree, whose AXSheet and AXPopover frames
    /// name the windows that draw them.
    func transientWindows(_ target: Target, inWindow nodes: [Node]) -> [TransientWindow] {
        let onScreen = Windows.list([.optionOnScreenOnly, .excludeDesktopElements])
        guard let targetIndex = onScreen.firstIndex(where: { $0.id == target.id }) else { return [] }
        let menuLevel = Int(CGWindowLevelForKey(.popUpMenuWindow))
        let drawnInside = nodes.compactMap { node -> (kind: String, frame: Rect)? in
            guard let frame = node.frame else { return nil }
            switch node.role {
            case "AXSheet": return ("sheet", frame)
            case "AXPopover": return ("popover", frame)
            default: return nil
            }
        }
        var axWindows: [CGWindowID: AXUIElement]?
        var found: [TransientWindow] = []
        for (index, info) in onScreen.enumerated() where info.pid == target.pid && info.id != target.id {
            guard found.count < Helper.transientLimit else { break }
            guard info.frame.width >= 4, info.frame.height >= 4, !Helper.ignoredLevels.contains(info.layer) else { continue }
            if info.layer == menuLevel {
                found.append(TransientWindow(info: info, kind: "menu"))
                continue
            }
            guard info.frame.intersects(target.info.frame), info.layer > 0 || index < targetIndex else { continue }
            if let match = drawnInside.first(where: { Helper.sameFrame($0.frame, info.frame) }) {
                found.append(TransientWindow(info: info, kind: match.kind))
                continue
            }
            // Without Accessibility a document window of the same app cannot be told from a panel.
            guard Permissions.accessibility else {
                if info.layer > 0 { found.append(TransientWindow(info: info, kind: "window")) }
                continue
            }
            if axWindows == nil {
                axWindows = [:]
                for window in AX.elements(target.app, Attr.windows) {
                    if let id = AX.windowId(window) { axWindows?[id] = window }
                }
            }
            guard let window = axWindows?[info.id] else {
                // Not one of the app's AX windows: a browser's popup, a panel AX does not list.
                found.append(TransientWindow(info: info, kind: "window"))
                continue
            }
            let role = AX.string(window, Attr.role)
            let subrole = AX.string(window, Attr.subrole)
            if subrole == "AXStandardWindow" || role == "AXHelpTag" { continue }
            found.append(TransientWindow(info: info, kind: Helper.transientKind(role: role, subrole: subrole)))
        }
        return found.reversed()
    }

    static func transientKind(role: String?, subrole: String?) -> String {
        switch role {
        case "AXMenu": return "menu"
        case "AXSheet": return "sheet"
        case "AXPopover": return "popover"
        default: return "window"
        }
    }

    static func sameFrame(_ a: Rect, _ b: Rect) -> Bool {
        abs(a.x - b.x) <= 2 && abs(a.y - b.y) <= 2 && abs(a.width - b.width) <= 2 && abs(a.height - b.height) <= 2
    }

    /// The subtrees to show after the window's own: the app's open menus, and
    /// the AX windows of the panels in `open`.
    func transientTrees(_ target: Target, open: [TransientWindow]) -> [TransientTree] {
        var trees: [TransientTree] = []
        for child in AX.elements(target.app, Attr.children) where AX.string(child, Attr.role) == "AXMenu" {
            trees.append(TransientTree(kind: "menu", frame: AX.frame(child), root: child))
        }
        let panels = open.filter { $0.kind != "menu" }
        guard !panels.isEmpty else { return trees }
        var axWindows: [CGWindowID: AXUIElement] = [:]
        for window in AX.elements(target.app, Attr.windows) {
            if let id = AX.windowId(window) { axWindows[id] = window }
        }
        for panel in panels {
            guard let window = axWindows[panel.info.id] else { continue }
            trees.append(TransientTree(kind: panel.kind, frame: panel.info.frame, root: window))
        }
        return trees
    }

    /// `transient` for get_window_state: each window's kind and frame in the
    /// target's screenshot pixels, and its own screenshot at the same scale.
    func transientShots(_ open: [TransientWindow], geometry: ShotGeometry, capture: Bool) -> [JSON] {
        open.map { window in
            let shot = geometry.shotRect(window.info.frame)
            var fields: [String: JSON] = [
                "kind": .string(window.kind),
                "x": JSON(Int(shot.x)),
                "y": JSON(Int(shot.y)),
                "width": JSON(Int(shot.width)),
                "height": JSON(Int(shot.height)),
            ]
            if capture {
                // A menu taller than the screen is still captured at a size an image can be.
                let width = max(1, min(Int(shot.width), 2 * ShotGeometry.maxWidth))
                let height = max(1, min(Int(shot.height), 2 * ShotGeometry.maxHeight))
                if let image = try? Capture.window(window.info.id, width: width, height: height),
                   let data = try? Capture.jpeg(image)
                {
                    fields["screenshot"] = .string(data.base64EncodedString())
                    fields["mime_type"] = "image/jpeg"
                }
            }
            return .object(fields)
        }
    }
}
