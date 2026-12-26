// Whether an element says its window is still loading, for get_window_state's
// settle: reading a window mid-load gives the agent a half-built page, and it
// acts on elements that are about to move or vanish.

public enum Loading {
    /// A web area that is not loaded yet, a busy indicator, or a progress
    /// indicator that is spinning (no value) or not full, within `visible`
    /// (the window's frame: a spinner scrolled out of sight does not count).
    /// `maxValue` is asked only of progress indicators.
    public static func shows(_ node: Node, loaded: Bool?, visible: Rect?, maxValue: () -> Double?) -> Bool {
        if node.role == "AXWebArea" { return loaded == false }
        guard node.role == "AXBusyIndicator" || node.role == "AXProgressIndicator" else { return false }
        guard let frame = node.frame, !frame.isEmpty else { return false }
        if let visible, !visible.intersects(frame) { return false }
        if node.role == "AXBusyIndicator" { return true }
        guard let value = node.value.flatMap({ Double($0) }) else { return true }
        guard let max = maxValue() else { return false }
        return value < max
    }
}
