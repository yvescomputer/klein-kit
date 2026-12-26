// A window's accessibility tree as the agent reads it: one line per element,
// indented by depth, with an id ("e12") the agent passes back to act on it.
// Ids are stable (ElementIds.swift): an element keeps its id from one call to
// the next for as long as it is in the window. Menus, popovers and sheets
// open over the window follow its own elements, each under a header line with
// its frame, which may lie outside the window's screenshot.
//
//   e0 window "Untitled" @0,0,800,600
//     e1 toolbar
//       e2 button "Send" [disabled] @700,10,60,24 actions=press,show menu
//     e3 text field "To" = "anna@example.com" [focused] @80,50,500,22
//   menu (open) @640,34,180,90
//     e7 menu
//       e8 menu item "Send Later" @640,38,180,22 actions=press
//
// The next call sends only what changed (TreeDiff.swift), one flat line each:
//
//   (diff from rev 7: 1 added, 2 removed, 1 changed; pass diff: false for the whole tree)
//   - e7
//   - e8
//   ~ e3 text field "To" = "bob@example.com" [focused] @80,50,500,22
//   + e9 text "Sent" @80,80,60,16
//
// Frames are in screenshot pixels, so they line up with the image.

public struct Node: Equatable {
    public var role: String
    public var subrole: String?
    public var title: String?
    public var label: String?
    public var value: String?
    public var placeholder: String?
    public var identifier: String?
    public var enabled: Bool?
    public var focused: Bool?
    public var selected: Bool?
    public var expanded: Bool?
    /// Global points.
    public var frame: Rect?
    public var actions: [String]
    public var valueSettable: Bool
    public var depth: Int

    public init(
        role: String, subrole: String? = nil, title: String? = nil, label: String? = nil, value: String? = nil,
        placeholder: String? = nil, identifier: String? = nil, enabled: Bool? = nil, focused: Bool? = nil,
        selected: Bool? = nil, expanded: Bool? = nil, frame: Rect? = nil, actions: [String] = [],
        valueSettable: Bool = false, depth: Int = 0
    ) {
        self.role = role
        self.subrole = subrole
        self.title = title
        self.label = label
        self.value = value
        self.placeholder = placeholder
        self.identifier = identifier
        self.enabled = enabled
        self.focused = focused
        self.selected = selected
        self.expanded = expanded
        self.frame = frame
        self.actions = actions
        self.valueSettable = valueSettable
        self.depth = depth
    }

    /// A password field: Klein never shows its value.
    public var isSecure: Bool {
        subrole == "AXSecureTextField" || role == "AXSecureTextField"
    }

    public var isTextInput: Bool {
        ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role) || subrole == "AXSearchField"
    }

    /// The name a person would read: the title, else the label, else the placeholder.
    public var name: String? {
        for candidate in [title, label] {
            if let text = candidate?.trimmed, !text.isEmpty { return text }
        }
        return nil
    }
}

extension String {
    var trimmed: String {
        var scalars = Substring.UnicodeScalarView(unicodeScalars)
        while let first = scalars.first, first.properties.isWhitespace { scalars.removeFirst() }
        while let last = scalars.last, last.properties.isWhitespace { scalars.removeLast() }
        return String(scalars)
    }

    func clipped(_ limit: Int) -> String {
        let flat = swapping("\n", for: " ")
        return flat.count <= limit ? flat : String(flat.prefix(limit)) + "…"
    }

    func swapping(_ target: Character, for replacement: String) -> String {
        var out = ""
        for character in self {
            if character == target { out += replacement } else { out.append(character) }
        }
        return out
    }
}

public enum Tree {
    static let roleNames: [String: String] = [
        "AXApplication": "application", "AXWindow": "window", "AXSheet": "sheet", "AXDrawer": "drawer",
        "AXButton": "button", "AXCheckBox": "checkbox", "AXRadioButton": "radio button",
        "AXPopUpButton": "pop-up button", "AXMenuButton": "menu button", "AXComboBox": "combo box",
        "AXTextField": "text field", "AXTextArea": "text area", "AXSecureTextField": "password field",
        "AXSearchField": "search field", "AXStaticText": "text", "AXLink": "link", "AXImage": "image",
        "AXGroup": "group", "AXScrollArea": "scroll area", "AXScrollBar": "scroll bar", "AXTable": "table",
        "AXRow": "row", "AXColumn": "column", "AXCell": "cell", "AXOutline": "outline", "AXList": "list",
        "AXWebArea": "web area", "AXSlider": "slider", "AXIncrementor": "stepper", "AXTabGroup": "tab group",
        "AXToolbar": "toolbar", "AXMenuBar": "menu bar", "AXMenuBarItem": "menu bar item", "AXMenu": "menu",
        "AXMenuItem": "menu item", "AXHeading": "heading", "AXSplitGroup": "split group", "AXSplitter": "splitter",
        "AXProgressIndicator": "progress", "AXBusyIndicator": "busy indicator", "AXValueIndicator": "value indicator",
        "AXDisclosureTriangle": "disclosure triangle", "AXColorWell": "color well", "AXDateField": "date field",
        "AXBrowser": "browser", "AXLayoutArea": "layout area", "AXLayoutItem": "layout item", "AXRuler": "ruler",
        "AXHelpTag": "help tag", "AXMatte": "matte", "AXGrowArea": "grow area", "AXLevelIndicator": "level indicator",
        "AXRelevanceIndicator": "relevance indicator", "AXHandle": "handle", "AXPopover": "popover",
        "AXUnknown": "unknown",
    ]

    static let actionNames: [String: String] = [
        "AXPress": "press", "AXIncrement": "increment", "AXDecrement": "decrement", "AXConfirm": "confirm",
        "AXCancel": "cancel", "AXShowMenu": "show menu", "AXPick": "pick", "AXRaise": "raise",
        "AXShowAlternateUI": "show alternate ui", "AXShowDefaultUI": "show default ui", "AXOpen": "open",
        "AXScrollToVisible": "scroll to visible", "AXZoomWindow": "zoom",
    ]

    /// "button", "password field", or the role without its AX prefix.
    public static func roleName(_ node: Node) -> String {
        if node.isSecure { return "password field" }
        if node.subrole == "AXSearchField" { return "search field" }
        if node.subrole == "AXTabButton" || (node.role == "AXRadioButton" && node.subrole == "AXTabButton") { return "tab" }
        if let name = roleNames[node.role] { return name }
        return node.role.hasPrefix("AX") ? String(node.role.dropFirst(2)).lowercased() : node.role.lowercased()
    }

    /// A friendly action name ("press"), or the raw one for custom actions.
    public static func actionName(_ action: String) -> String {
        if let name = actionNames[action] { return name }
        // Custom actions arrive as "Name:Reply\nTarget:...\nSelector:..."; keep the name.
        if action.hasPrefix("Name:") {
            let rest = action.dropFirst(5)
            return String(rest.prefix { $0 != "\n" })
        }
        return action
    }

    /// The raw AX action for a name the agent passes ("press" or "AXPress").
    public static func axAction(for name: String, available: [String]) -> String? {
        if available.contains(name) { return name }
        let lowered = name.lowercased().trimmed
        return available.first { actionName($0).lowercased() == lowered || $0.lowercased() == "ax" + lowered.swapping(" ", for: "") }
    }

    /// One line for one element. With `anywhere` (menus, popovers and sheets
    /// drawn over the window), the frame is given even outside the window.
    public static func line(id: Int, node: Node, geometry: ShotGeometry?, depth: Int, anywhere: Bool = false) -> String {
        var parts = [String(repeating: "  ", count: depth) + "e\(id)", roleName(node)]
        if let name = node.name { parts.append("\"\(name.clipped(120))\"") }
        if node.isSecure {
            parts.append("= (hidden)")
        } else if let value = node.value?.trimmed, !value.isEmpty, value != node.name {
            parts.append("= \"\(value.clipped(200))\"")
        } else if let placeholder = node.placeholder?.trimmed, !placeholder.isEmpty, node.isTextInput {
            parts.append("(placeholder \"\(placeholder.clipped(80))\")")
        }
        var flags: [String] = []
        if node.enabled == false { flags.append("disabled") }
        if node.focused == true { flags.append("focused") }
        if node.selected == true { flags.append("selected") }
        if let expanded = node.expanded { flags.append(expanded ? "expanded" : "collapsed") }
        if node.valueSettable, node.isTextInput || ["AXSlider", "AXCheckBox"].contains(node.role) { flags.append("editable") }
        if !flags.isEmpty { parts.append("[" + flags.joined(separator: ",") + "]") }
        // An open menu reaches past the window's edges; its items are still where they are.
        let unbounded = anywhere || node.role == "AXMenu" || node.role == "AXMenuItem"
        if let frame = node.frame, let geometry, unbounded ? !frame.isEmpty : geometry.shows(frame) {
            parts.append(at(frame, geometry))
        } else if node.frame != nil {
            parts.append("(offscreen)")
        }
        // Every action perform_action takes, menus, raise and the clipboard
        // included; scrolling an element into view is what scroll is for.
        let actions = node.actions.filter { $0 != "AXScrollToVisible" }.map(actionName)
        if !actions.isEmpty { parts.append("actions=" + actions.joined(separator: ",")) }
        return parts.joined(separator: " ")
    }

    /// "@x,y,w,h": a global rect in screenshot pixels.
    static func at(_ frame: Rect, _ geometry: ShotGeometry) -> String {
        let shot = geometry.shotRect(frame)
        return "@\(Int(shot.x)),\(Int(shot.y)),\(Int(shot.width)),\(Int(shot.height))"
    }

    /// Every line of the tree, keyed for TreeDiff: "e12" for an element, and
    /// "menu (open)" ("menu (open) 2" for a second menu) for a section header.
    public static func lines(_ sections: [TreeSection], geometry: ShotGeometry?) -> [TreeLine] {
        var out: [TreeLine] = []
        var headers: [String: Int] = [:]
        for section in sections {
            var indent = 0
            if let kind = section.kind {
                let label = "\(kind) (open)"
                let count = (headers[label] ?? 0) + 1
                headers[label] = count
                let key = count > 1 ? "\(label) \(count)" : label
                var text = key
                if let frame = section.frame, let geometry, !frame.isEmpty { text += " " + at(frame, geometry) }
                out.append(TreeLine(key: key, text: text))
                indent = 1
            }
            for (node, id) in zip(section.nodes, section.ids) {
                let text = line(id: id, node: node, geometry: geometry, depth: node.depth + indent, anywhere: section.kind != nil)
                out.append(TreeLine(key: "e\(id)", text: text))
            }
        }
        return out
    }

    /// The tree text. With `query`, only elements whose role, name, value or
    /// identifier contains it (case-insensitively), without indentation or headers.
    public static func render(_ sections: [TreeSection], geometry: ShotGeometry?, query: String? = nil) -> String {
        guard let needle = query?.trimmed.lowercased(), !needle.isEmpty else {
            return lines(sections, geometry: geometry).map(\.text).joined(separator: "\n")
        }
        var out: [String] = []
        for section in sections {
            for (node, id) in zip(section.nodes, section.ids) {
                let haystack = [roleName(node), node.name, node.isSecure ? nil : node.value, node.identifier, node.placeholder]
                    .compactMap { $0?.lowercased() }
                guard haystack.contains(where: { $0.contains(needle) }) else { continue }
                out.append(line(id: id, node: node, geometry: geometry, depth: 0, anywhere: section.kind != nil))
            }
        }
        return out.joined(separator: "\n")
    }

    /// One window's elements, numbered by `ids` (by position when nil).
    public static func render(_ nodes: [Node], ids: [Int]? = nil, geometry: ShotGeometry?, query: String? = nil) -> String {
        render([TreeSection(nodes: nodes, ids: ids ?? Array(nodes.indices))], geometry: geometry, query: query)
    }
}

/// One line of the tree, and what identifies it from one call to the next.
public struct TreeLine: Equatable {
    /// "e12", or a section header's label ("menu (open)").
    public var key: String
    /// The line as rendered, indented.
    public var text: String

    public init(key: String, text: String) {
        self.key = key
        self.text = text
    }
}

/// A part of the tree: the window's own elements, or a menu, popover or sheet open over it.
public struct TreeSection {
    /// "menu", "popover", "sheet" or "window" for UI open over the target; nil for the target window itself.
    public var kind: String?
    /// Where the section is, in global points, for its header line.
    public var frame: Rect?
    public var nodes: [Node]
    /// Each node's element id, in the same order.
    public var ids: [Int]

    public init(kind: String? = nil, frame: Rect? = nil, nodes: [Node], ids: [Int]) {
        self.kind = kind
        self.frame = frame
        self.nodes = nodes
        self.ids = ids
    }
}
