// get_window_state's tree: the window's elements, then whatever the app has
// open over it (Transient.swift), numbered with the window's stable ids
// (ElementIds.swift), and sent as a diff from the last tree the agent read
// when that is shorter (TreeDiff.swift). Also the focused element's line and
// its selected text, so the agent knows where typing would go.

import ApplicationServices
import Foundation
import KleinComputerCore

extension Helper {
    static let selectedTextLimit = 2000
    /// Revs kept per window to accept an older rev's element ids.
    static let revsKept = 500

    /// Reads the tree, records the window's snapshot, and returns the result
    /// fields: rev, tree, diff, truncated, and focused and selected_text when known.
    func readTree(
        _ target: Target, window: AXUIElement, walked: Walked, open: [TransientWindow], query: String?, wantsDiff: Bool, sinceRev: Int?,
        maxNodes: Int, settleTimedOut: Bool
    ) -> [String: JSON] {
        let geometry = target.geometry
        let previous = snapshots[target.id]
        var parts: [(kind: String?, frame: Rect?, walked: Walked)] = [(nil, nil, walked)]
        var seen = Set(walked.elements)
        for tree in transientTrees(target, open: open) {
            let part = walk(tree.root, maxNodes: min(Helper.transientNodes, maxNodes), skipping: seen)
            guard !part.nodes.isEmpty else { continue }
            seen.formUnion(part.elements)
            parts.append((tree.kind, tree.frame, part))
        }
        let truncated = parts.contains { $0.walked.truncated }

        // A walk cut short leaves elements out that are still there: they keep their ids.
        var ids = previous?.ids ?? ElementIds()
        let all = parts.flatMap(\.walked.elements)
        let assigned = ids.assign(all, forgetOthers: !truncated)
        var elements: [Int: AXUIElement] = [:]
        for (id, element) in zip(assigned, all) { elements[id] = element }
        var sections: [TreeSection] = []
        var offset = 0
        for part in parts {
            let count = part.walked.nodes.count
            sections.append(TreeSection(kind: part.kind, frame: part.frame, nodes: part.walked.nodes, ids: Array(assigned[offset..<offset + count])))
            offset += count
        }
        let lines = Tree.lines(sections, geometry: geometry)

        var fields: [String: JSON] = [:]
        if let focused = focusedElement(target) {
            var line: String?
            if let id = ids.id(of: focused), elements[id] != nil {
                let key = "e\(id)"
                line = lines.first { $0.key == key }?.text.trimmingCharacters(in: .whitespaces)
            } else if AX.belongs(focused, to: window, id: target.id), let node = walk(focused, maxNodes: 1).nodes.first {
                // Past max_nodes: it gets an id all the same, so the agent can act on it.
                let id = ids.id(for: focused)
                elements[id] = focused
                line = Tree.line(id: id, node: node, geometry: geometry, depth: 0)
            }
            if let line {
                fields["focused"] = .string(line)
                if !AX.isSecure(focused), let selected = AX.string(focused, Attr.selectedText), !selected.isEmpty {
                    fields["selected_text"] = .string(String(selected.prefix(Helper.selectedTextLimit)))
                }
            }
        }

        let rev = nextRev
        nextRev += 1
        let hasQuery = !(query?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        var isDiff = false
        let text: String
        if hasQuery {
            text = Tree.render(sections, geometry: geometry, query: query)
        } else if wantsDiff, let shown = previous?.shown, shown.rev == sinceRev, let diff = TreeDiff.text(from: shown.lines, to: lines, since: shown.rev) {
            text = diff
            isDiff = true
        } else {
            text = lines.map(\.text).joined(separator: "\n")
        }
        var revs = previous?.revs ?? []
        revs.insert(rev)
        if revs.count > Helper.revsKept { revs = Set(revs.sorted().suffix(Helper.revsKept)) }
        snapshots[target.id] = Snapshot(
            rev: rev, elements: elements, ids: ids, revs: revs,
            // A query shows only part of the tree; the next diff is still from the last whole one the agent read.
            shown: hasQuery ? previous?.shown : (rev, lines),
            at: Date(), settleTimedOut: settleTimedOut
        )
        fields["rev"] = JSON(rev)
        fields["tree"] = .string(text)
        fields["diff"] = .bool(isDiff)
        fields["truncated"] = .bool(truncated)
        return fields
    }
}
