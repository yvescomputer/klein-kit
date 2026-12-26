// What changed in a window's tree since the agent last read it. The agent
// works in a loop (read the window, act, read it again), and most actions
// change a few lines of a tree of hundreds, so after the first call it gets
// only those lines, keyed by element id (ids are stable, ElementIds.swift):
//
//   (diff from rev 7: 1 added, 1 removed, 1 changed; pass diff: false for the whole tree)
//   - e12
//   ~ e3 text field "To" = "bob@example.com" [focused] @80,50,500,22
//   + e40 button "Undo" @700,10,60,24 actions=press
//
// Removed elements come first, by id alone; then added (+) and changed (~)
// lines in tree order, without indentation. A line counts as changed when its
// text did (a new value, flag or frame); an element that only moved to another
// parent at the same place reads the same and is left out. When most of the
// tree changed (a new page, another tab), the whole tree reads better than a
// diff of it, and the agent gets that instead.

public enum TreeDiff {
    /// More than this share of the lines changed: send the whole tree.
    public static let fullTreeShare = 0.6

    public struct Counts: Equatable {
        public var added = 0
        public var removed = 0
        public var changed = 0

        public init(added: Int = 0, removed: Int = 0, changed: Int = 0) {
            self.added = added
            self.removed = removed
            self.changed = changed
        }

        public var total: Int { added + removed + changed }
    }

    /// The diff of `new` against `old` (the tree of rev `since`), or nil when
    /// the whole tree should go instead: there was no earlier tree, or more
    /// than `fullTreeShare` of the lines changed.
    public static func text(from old: [TreeLine], to new: [TreeLine], since rev: Int) -> String? {
        guard !old.isEmpty else { return nil }
        var before: [String: String] = [:]
        for line in old { before[line.key] = line.text.trimmed }
        let present = Set(new.map(\.key))
        var counts = Counts()
        var removed: [String] = []
        var seen: Set<String> = []
        for line in old where !present.contains(line.key) && seen.insert(line.key).inserted {
            removed.append("- \(line.key)")
            counts.removed += 1
        }
        var changes: [String] = []
        seen = []
        for line in new where seen.insert(line.key).inserted {
            let text = line.text.trimmed
            guard let previous = before[line.key] else {
                changes.append("+ \(text)")
                counts.added += 1
                continue
            }
            if previous != text {
                changes.append("~ \(text)")
                counts.changed += 1
            }
        }
        if counts.total == 0 { return "(no changes since rev \(rev))" }
        let lines = Set(old.map(\.key)).union(present).count
        if Double(counts.total) > fullTreeShare * Double(lines) { return nil }
        let header = "(diff from rev \(rev): \(counts.added) added, \(counts.removed) removed, \(counts.changed) changed; pass diff: false for the whole tree)"
        return ([header] + removed + changes).joined(separator: "\n")
    }
}
