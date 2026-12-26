// The parts of the picture that need no Mac: its size, when to encode a
// frame, H.264's two framings and how often to try again.

import Foundation

public enum RemoteSize {
    /// H.264's level 5.2, which every hardware decoder a viewer may have stops at.
    static let longest = 4096.0
    static let shortest = 2304.0

    /// The picture's size in pixels: the display's shape, as large as fits the
    /// viewer, never above the display's own pixels, and even as 4:2:0 needs.
    public static func fit(display: RemoteDisplayInfo, view: (width: Int, height: Int)) -> (width: Int, height: Int) {
        let width = max(1, display.frame.width * display.scale)
        let height = max(1, display.frame.height * display.scale)
        let limit = width >= height ? (longest, shortest) : (shortest, longest)
        let scale = min(1, Double(view.width) / width, Double(view.height) / height, limit.0 / width, limit.1 / height)
        func even(_ value: Double) -> Int { max(16, Int((value * scale / 2).rounded()) * 2) }
        // Rounding may not climb back above what fits.
        func within(_ value: Int, _ most: Double) -> Int { Double(value) > most ? max(16, value - 2) : value }
        return (within(even(width), min(width, Double(view.width), limit.0)), within(even(height), min(height, Double(view.height), limit.1)))
    }
}

/// When to encode. It spends a credit only on a picture the viewer hasn't
/// seen, always the newest one, and once motion stops sends the same picture
/// again so the encoder can spend its bits on making still text crisp.
public struct FramePacer {
    public enum Decision: Equatable {
        case encode(keyframe: Bool)
        /// Nothing now; ask again then.
        case wait(until: Double)
        case idle
    }

    /// After the last change, seconds. A fast link is done after one or two, a slow one takes small steps.
    static let polish = [0.08, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75]
    /// How many when the encoder can't say how good a frame came out.
    static let blindPolish = 4
    /// More credits than ScreenHost ever grants at once mean a mistake, not a fast link.
    static let mostCredits = 64

    public private(set) var credits = 0
    private var hasPicture = false
    private var dirty = false
    private var keyframe = true
    private var encoding = false
    private var changedAt = 0.0
    private var polished = 0
    private var polishes = FramePacer.polish.count
    private var notBefore = 0.0

    public init() {}

    public mutating func credit(_ n: Int) { credits = min(FramePacer.mostCredits, credits + n) }

    /// The screen changed: there is a newer picture.
    public mutating func picture(now: Double) {
        hasPicture = true
        dirty = true
        changedAt = now
        polished = 0
    }

    /// The next frame must stand on its own: `refresh`, a new size or a new encoder.
    public mutating func needKeyframe() {
        keyframe = true
        polished = 0
    }

    /// The picture is of a display or a size nobody asks for any more.
    public mutating func forgetPicture() {
        hasPicture = false
        dirty = false
        needKeyframe()
    }

    public func next(now: Double) -> Decision {
        guard credits > 0, hasPicture, !encoding else { return .idle }
        if now < notBefore { return .wait(until: notBefore) }
        if dirty || keyframe { return .encode(keyframe: keyframe) }
        guard polished < polishes else { return .idle }
        let due = changedAt + FramePacer.polish[polished]
        return now >= due ? .encode(keyframe: false) : .wait(until: due)
    }

    /// Takes the decision to encode: the picture as it is now goes in.
    public mutating func began(now: Double) {
        credits -= 1
        encoding = true
        if !dirty, !keyframe { polished += 1 } else { changedAt = now }
        dirty = false
        keyframe = false
    }

    /// The frame is on its way. `crisp`: another couldn't improve it; nil when nobody knows.
    public mutating func sent(crisp: Bool?) {
        encoding = false
        polishes = crisp.map { $0 ? 0 : FramePacer.polish.count } ?? FramePacer.blindPolish
    }

    /// The encoder made nothing of it (over its bit budget, or an error): the credit comes back, and it's tried again shortly.
    public mutating func dropped(keyframe wasKeyframe: Bool, now: Double) {
        encoding = false
        credits += 1
        dirty = true
        keyframe = keyframe || wasKeyframe
        notBefore = now + 0.015
    }
}

/// How finely to encode each frame. An encoder's own rate control leaves still
/// text blurry on a slow link and can fall seconds behind after a video. This
/// one asks how much of the screen changed: a typed letter is crisp at once, a
/// whole new window comes quickly and rough, and FramePacer's polish follows.
public struct RemoteQuality {
    /// H.264's quantiser: text is as good as the original at 22 and can still be read around 40.
    static let best = 22.0
    static let worst = 48.0
    /// How much a finer quantiser costs: twice the bytes for each 9 steps down, measured on text.
    static let doubling = 9.0
    /// This many seconds of the link may be on their way at once: all for one frame, or shared by several.
    static let burst = 0.25
    /// What a frame gets when that's used up.
    static let least = 1.0 / 60

    /// Bytes a changed pixel takes at 30.
    private var detail = 0.18
    /// Seconds of the link the frames so far still take, as of `at`.
    private var underway = 0.0
    private var at = 0.0
    private var quantiser = RemoteQuality.worst

    public init() {}

    /// Whether the picture the viewer has is as good as it gets.
    public var crisp: Bool { quantiser <= RemoteQuality.best }

    private static func size(at quantiser: Double) -> Double { pow(2, (30 - quantiser) / doubling) }

    /// The quantiser for the next frame. `changed`: how much of the screen, 0...1; 0 sends the same picture again.
    public mutating func next(changed: Double, pixels: Int, keyframe: Bool, kbps: Int, now: Double) -> Int {
        underway = max(0, underway - (now - at))
        at = now
        let budget = Double(kbps) * 125 * max(RemoteQuality.least, RemoteQuality.burst - underway)
        func fitting(_ bytes: Double) -> Double { 30 + RemoteQuality.doubling * log2(max(bytes, 1) / budget) }
        let whole = detail * Double(pixels)
        var wanted: Double
        if keyframe {
            wanted = fitting(whole)
        } else if changed > 0 {
            // What didn't change gets better along with what did: not all of it at once.
            wanted = max(fitting(whole * min(1, changed)), quantiser - 10)
        } else {
            // About a third of a frame's bytes again.
            wanted = min(fitting(whole / 3), quantiser - 4)
        }
        quantiser = min(RemoteQuality.worst, max(RemoteQuality.best, wanted)).rounded()
        return Int(quantiser)
    }

    /// What came of it.
    public mutating func made(bytes: Int, changed: Double, pixels: Int, keyframe: Bool, kbps: Int) {
        underway += Double(bytes) / Double(kbps * 125)
        let atThirty = Double(bytes) / RemoteQuality.size(at: quantiser)
        // A few changed pixels say little about the rest.
        guard keyframe || changed > 0.05 else { return }
        let found = min(1, atThirty / (Double(pixels) * (keyframe ? 1 : min(1, changed))))
        // Scrolling is cheap and says nothing about what a new window will take, so this sinks slowly.
        detail = keyframe || found > detail ? max(0.02, found) : max(0.02, detail * 0.998)
    }
}

public enum AnnexB {
    static let startCode: [UInt8] = [0, 0, 0, 1]

    /// VideoToolbox's length-prefixed NAL units as Annex B, with the parameter
    /// sets in front of a keyframe. Nil when the lengths don't add up.
    public static func accessUnit(avcc: Data, lengthSize: Int, parameterSets: [Data]) -> Data? {
        guard (1...4).contains(lengthSize) else { return nil }
        var out = Data(capacity: avcc.count + parameterSets.reduce(16) { $0 + $1.count + 4 })
        for set in parameterSets {
            out.append(contentsOf: startCode)
            out.append(set)
        }
        var index = avcc.startIndex
        while index < avcc.endIndex {
            guard avcc.endIndex - index > lengthSize else { return nil }
            let length = avcc[index..<index + lengthSize].reduce(0) { $0 << 8 | Int($1) }
            index += lengthSize
            guard length > 0, length <= avcc.endIndex - index else { return nil }
            out.append(contentsOf: startCode)
            out.append(avcc[index..<index + length])
            index += length
        }
        return out
    }
}

/// How long to wait before starting the picture again, and when to give up.
/// A picture that comes starts the count over.
public struct RemoteRetries {
    static let delays = [0.1, 0.3, 1, 2, 4, 8, 8]
    private var failures = 0

    public init() {}

    /// Nil: enough.
    public mutating func next() -> Double? {
        guard failures < RemoteRetries.delays.count else { return nil }
        defer { failures += 1 }
        return RemoteRetries.delays[failures]
    }

    public mutating func worked() { failures = 0 }
}
