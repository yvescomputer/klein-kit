// The agent cursor's arithmetic, kept apart from AppKit so it tests anywhere:
// where its overlay goes, where the arrow's tip sits inside it, how long a
// glide takes, and how a drag's time is spread along its path. The drawing
// itself is AgentCursor.swift in KleinComputerMac.
//
// Two coordinate spaces meet here. Klein's helper works in CG global points
// (origin at the top left of the main display, y down: CGWindowList, AX and
// CGEvent all agree). AppKit places windows in Cocoa screen points (origin at
// the bottom left of the main display, y up), and a non-flipped view's layers
// are y-up too.

public enum CursorMath {
    /// The Computer pane's arrow, in its 16x20 viewBox (SVG, y down):
    /// `M1 1 L1 16 L5 12 L8 19 L11 18 L8 11 L14 11 Z`. (1, 1) is the tip.
    public static let arrowViewBox = (width: 16.0, height: 20.0)
    public static let arrowOutline: [(x: Double, y: Double)] = [
        (1, 1), (1, 16), (5, 12), (8, 19), (11, 18), (8, 11), (14, 11),
    ]
    /// Drawn at 1.4x: about 22x28 points.
    public static let arrowScale = 1.4

    /// Glides take about 300 ms, never more than this.
    public static let maxGlide = 0.45
    /// The click ripple's ring grows from 28 to 44 points across while it fades.
    public static let rippleDiameters = (from: 28.0, to: 44.0)
    public static let rippleDuration = 0.45
    /// With no action for this long, the cursor fades out.
    public static let idleFade = 8.0

    /// A CG global rect (top-left origin) as a Cocoa screen rect (bottom-left
    /// origin), given the main display's height in points.
    public static func cocoaFrame(_ rect: Rect, primaryHeight: Double) -> Rect {
        Rect(x: rect.x, y: primaryHeight - rect.y - rect.height, width: rect.width, height: rect.height)
    }

    /// A CG global point in the y-up coordinates of an overlay that covers
    /// `frame` (the target window's CG frame) exactly.
    public static func local(x: Double, y: Double, in frame: Rect) -> (x: Double, y: Double) {
        (x - frame.x, frame.height - (y - frame.y))
    }

    /// The arrow's outline in a y-up layer of `arrowSize`, ready for a CGPath.
    public static func arrowPoints() -> [(x: Double, y: Double)] {
        arrowOutline.map { ($0.x * arrowScale, (arrowViewBox.height - $0.y) * arrowScale) }
    }

    public static var arrowSize: (width: Double, height: Double) {
        (arrowViewBox.width * arrowScale, arrowViewBox.height * arrowScale)
    }

    /// The tip as a layer anchor point (unit coordinates, y up), so that
    /// setting the arrow layer's position puts the tip on the target.
    public static var tipAnchor: (x: Double, y: Double) {
        let tip = arrowOutline[0]
        return (tip.x / arrowViewBox.width, (arrowViewBox.height - tip.y) / arrowViewBox.height)
    }

    /// How long a glide over `distance` points takes: about 300 ms for a
    /// typical 400-point hop, quicker for short ones, at most `maxGlide`.
    /// Growing with the square root keeps long hops from dragging on while
    /// short ones still read as movement. Nowhere to go takes no time.
    public static func glideDuration(distance: Double) -> Double {
        guard distance.isFinite, distance >= 1 else { return 0 }
        return min(maxGlide, 0.08 + 0.22 * (distance / 400).squareRoot())
    }

    public static func distance(_ a: (x: Double, y: Double), _ b: (x: Double, y: Double)) -> Double {
        ((a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y)).squareRoot()
    }

    /// Key times (0 to 1) for an animation along `points` at a steady speed:
    /// each point is reached in proportion to the path length before it.
    /// A path that goes nowhere spreads its points evenly.
    public static func keyTimes(along points: [(x: Double, y: Double)]) -> [Double] {
        guard points.count > 1 else { return points.isEmpty ? [] : [0] }
        var lengths = [0.0]
        for index in 1..<points.count {
            lengths.append(lengths[index - 1] + distance(points[index - 1], points[index]))
        }
        let total = lengths[lengths.count - 1]
        guard total > 0 else { return (0..<points.count).map { Double($0) / Double(points.count - 1) } }
        return lengths.map { $0 / total }
    }
}
