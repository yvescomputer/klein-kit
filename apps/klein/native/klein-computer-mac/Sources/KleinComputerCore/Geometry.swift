// Screenshot geometry. Everything on macOS that the helper touches uses the
// same space: global display points with the origin at the top left of the
// main display and y growing down (CGWindowList bounds, AX positions and
// CGEvent locations all agree). The agent sees a window's screenshot instead,
// in pixels with (0,0) at the window's top left, at most 1280x800, so it
// never needs to know where the window is or how big the user's screens are.

public struct Rect: Equatable {
    public var x: Double
    public var y: Double
    public var width: Double
    public var height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    public var midX: Double { x + width / 2 }
    public var midY: Double { y + height / 2 }
    public var isEmpty: Bool { !(width > 0 && height > 0) }

    public func contains(x px: Double, y py: Double) -> Bool {
        px >= x && py >= y && px < x + width && py < y + height
    }

    public func intersects(_ other: Rect) -> Bool {
        x < other.x + other.width && other.x < x + width && y < other.y + other.height && other.y < y + height
    }
}

public struct ShotGeometry: Equatable {
    /// The window's frame in global points.
    public let frame: Rect
    public let pixelWidth: Int
    public let pixelHeight: Int
    /// Screenshot pixels per point (at most 1).
    public let scale: Double

    public static let maxWidth = 1280
    public static let maxHeight = 800

    /// The screenshot size for a window: its size in points, scaled down to fit
    /// 1280x800. It depends only on the frame, so coordinates from the last
    /// screenshot stay valid while the window keeps its size.
    public init(frame: Rect, maxWidth: Int = ShotGeometry.maxWidth, maxHeight: Int = ShotGeometry.maxHeight) {
        self.frame = frame
        let width = max(frame.width, 1)
        let height = max(frame.height, 1)
        let scale = min(1, Double(maxWidth) / width, Double(maxHeight) / height)
        self.scale = scale
        pixelWidth = max(1, Int((width * scale).rounded()))
        pixelHeight = max(1, Int((height * scale).rounded()))
    }

    /// The global point under screenshot pixel (x, y), or an error when it is outside the window.
    public func screenPoint(x: Double, y: Double) throws -> (x: Double, y: Double) {
        guard x.isFinite, y.isFinite, x >= 0, y >= 0, x < Double(pixelWidth), y < Double(pixelHeight) else {
            throw HelperError.invalid(
                "(\(JSON.format(x)), \(JSON.format(y))) is outside the window's \(pixelWidth)x\(pixelHeight) screenshot"
            )
        }
        return (frame.x + (x + 0.5) / scale, frame.y + (y + 0.5) / scale)
    }

    /// A global rect in screenshot pixels, rounded outwards.
    public func shotRect(_ rect: Rect) -> Rect {
        let left = ((rect.x - frame.x) * scale).rounded(.down)
        let top = ((rect.y - frame.y) * scale).rounded(.down)
        let right = ((rect.x + rect.width - frame.x) * scale).rounded(.up)
        let bottom = ((rect.y + rect.height - frame.y) * scale).rounded(.up)
        return Rect(x: left, y: top, width: right - left, height: bottom - top)
    }

    /// Whether a global rect shows at least partly in the screenshot.
    public func shows(_ rect: Rect) -> Bool { !rect.isEmpty && frame.intersects(rect) }
}
