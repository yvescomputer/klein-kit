// Element ids that hold across get_window_state calls. The agent reads "e12"
// in one tree and acts on it a call or two later; if every call numbered the
// elements afresh, e12 could be another button by then. So each window keeps
// a map from element to id: an element keeps its id for as long as it is in
// the window, a new element gets the next number, and a number is never
// handed out twice, so an id that is gone stays gone instead of naming
// something else.
//
// The key is AXUIElement in the helper (Hashable through CFEqual/CFHash); it
// is generic here so the rules are tested without Accessibility.

public struct ElementIds<Key: Hashable> {
    public private(set) var ids: [Key: Int] = [:]
    /// The next id to hand out. Never goes down.
    public private(set) var next = 0
    /// A walk cut short (max_nodes) keeps the elements it did not reach, so
    /// they keep their ids next time; this many is where even those go.
    public static var keepLimit: Int { 5000 }

    public init() {}

    public func id(of key: Key) -> Int? { ids[key] }

    /// The id for one element, handing out the next one if it has none.
    public mutating func id(for key: Key) -> Int {
        if let id = ids[key] { return id }
        let id = next
        next += 1
        ids[key] = id
        return id
    }

    /// Ids for `keys` in order. Known elements keep theirs; new ones are
    /// numbered in the order they come. With `forgetOthers`, elements not in
    /// `keys` are gone from the window and lose their ids for good.
    public mutating func assign(_ keys: [Key], forgetOthers: Bool = true) -> [Int] {
        let out = keys.map { id(for: $0) }
        if forgetOthers || ids.count > Self.keepLimit {
            let present = Set(keys)
            ids = ids.filter { present.contains($0.key) }
        }
        return out
    }
}
