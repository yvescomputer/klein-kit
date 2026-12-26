// What `--remote-screen` reads and writes (docs/remote-control-internals.md):
// one JSON object per line in, records of kind, length and payload out. The
// messages are packages/protocol/src/remote.ts's.

import Foundation

public enum RemoteButton: String, CaseIterable {
    // In the order a drag with several held is named after.
    case left, right, middle
}

public enum RemoteScrollPhase: String {
    case begin, change, end, momentum
    case momentumEnd = "momentum-end"
}

public enum RemoteCommand: Equatable {
    /// `relock`: takes over from a session that owed the Mac its lock.
    case start(display: String?, viewOnly: Bool, nested: Bool, relock: Bool)
    case credit(Int)
    case bitrate(kbps: Int)
    /// `relock` false: the session taking over sees to the lock.
    case stop(relock: Bool)
    case view(width: Int, height: Int, fps: Int?)
    case display(String)
    case refresh
    case move(x: Double, y: Double)
    case button(RemoteButton, down: Bool, x: Double, y: Double, clicks: Int)
    case scroll(dx: Double, dy: Double, phase: RemoteScrollPhase?)
    case key(code: String, down: Bool)
    case text(id: Int, text: String, enter: Bool)
    case release
    case wake
    case unlock(id: Int, password: String)
    case lock

    /// Nil for anything malformed or unknown. Says nothing about what was wrong: a line may hold a password.
    public static func parse(_ line: String) -> RemoteCommand? {
        guard let m = try? JSON.parse(line), let type = m["t"]?.string else { return nil }
        func unit(_ key: String) -> Double? { m[key]?.number.map { min(1, max(0, $0)) } }
        switch type {
        case "start":
            return .start(display: m["display"]?.string, viewOnly: m["viewOnly"]?.bool ?? false, nested: m["nested"]?.bool ?? false, relock: m["relock"]?.bool ?? false)
        case "credit":
            guard let n = m["n"]?.int, n > 0 else { return nil }
            return .credit(n)
        case "bitrate":
            guard let kbps = m["kbps"]?.int, kbps > 0 else { return nil }
            return .bitrate(kbps: kbps)
        case "stop": return .stop(relock: m["relock"]?.bool ?? true)
        case "view":
            guard let width = m["width"]?.int, let height = m["height"]?.int, width >= 16, height >= 16 else { return nil }
            return .view(width: width, height: height, fps: m["fps"]?.int.flatMap { $0 > 0 ? $0 : nil })
        case "display": return m["id"]?.string.map { .display($0) }
        case "refresh": return .refresh
        case "move":
            guard let x = unit("x"), let y = unit("y") else { return nil }
            return .move(x: x, y: y)
        case "button":
            guard let button = m["button"]?.string.flatMap(RemoteButton.init), let down = m["down"]?.bool,
                  let x = unit("x"), let y = unit("y")
            else { return nil }
            return .button(button, down: down, x: x, y: y, clicks: min(3, max(1, m["clicks"]?.int ?? 1)))
        case "scroll":
            guard let dx = m["dx"]?.number, let dy = m["dy"]?.number, abs(dx) <= 10_000, abs(dy) <= 10_000 else { return nil }
            return .scroll(dx: dx, dy: dy, phase: m["phase"]?.string.flatMap(RemoteScrollPhase.init))
        case "key":
            guard let code = m["code"]?.string, let down = m["down"]?.bool else { return nil }
            return .key(code: code, down: down)
        case "text":
            guard let id = m["id"]?.int, let text = m["text"]?.string else { return nil }
            return .text(id: id, text: text, enter: m["enter"]?.bool ?? false)
        case "release": return .release
        case "wake": return .wake
        case "unlock":
            guard let id = m["id"]?.int, let password = m["password"]?.string, !password.isEmpty else { return nil }
            return .unlock(id: id, password: password)
        case "lock": return .lock
        default: return nil
        }
    }

    /// Whether a view-only session may do it.
    public var onlyLooks: Bool {
        switch self {
        case .start, .credit, .bitrate, .stop, .view, .display, .refresh, .release: return true
        case .move, .button, .scroll, .key, .text, .wake, .unlock, .lock: return false
        }
    }
}

/// So that printing one, on purpose or in an error, never shows what someone typed.
extension RemoteCommand: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    public var description: String { "RemoteCommand" }
    public var debugDescription: String { description }
    public var customMirror: Mirror { Mirror(self, children: []) }
}

public struct RemoteDisplayInfo: Equatable {
    public let id: String
    public let name: String
    /// Global points, top-left origin.
    public let frame: Rect
    public let scale: Double
    public let primary: Bool

    public init(id: String, name: String, frame: Rect, scale: Double, primary: Bool) {
        self.id = id
        self.name = name
        self.frame = frame
        self.scale = scale
        self.primary = primary
    }

    public var json: JSON {
        [
            "id": .string(id), "name": .string(name), "width": JSON(frame.width), "height": JSON(frame.height),
            "scale": JSON(scale), "primary": .bool(primary),
        ]
    }

    /// The asked-for display, else the main one.
    public static func choose(_ id: String?, from displays: [RemoteDisplayInfo]) -> RemoteDisplayInfo? {
        displays.first { $0.id == id } ?? displays.first { $0.primary } ?? displays.first
    }
}

/// The messages the helper writes.
public enum RemoteMessage {
    /// `accessibility` and `screenRecording` say which grant is missing.
    public static func status(
        displays: [RemoteDisplayInfo], locked: Bool, accessibility: Bool, screenRecording: Bool, viewOnly: Bool = false, onConsole: Bool = true
    ) -> JSON {
        var fields: [String: JSON] = [
            "t": "status", "platform": "macos", "locked": .bool(locked), "displays": .array(displays.map(\.json)),
            "accessibility": .bool(accessibility), "screenRecording": .bool(screenRecording),
        ]
        var problem: (String, String)?
        if !screenRecording || !(accessibility || viewOnly) {
            let missing = [screenRecording ? nil : "Screen Recording", accessibility || viewOnly ? nil : "Accessibility"].compactMap { $0 }
            problem = (
                "permission",
                "On that Mac, open System Settings > Privacy & Security and allow \(missing.joined(separator: " and ")) for Klein Computer."
            )
        } else if !onConsole {
            problem = ("no-screen", "Someone else is signed in at that Mac's screen right now.")
        } else if displays.isEmpty {
            problem = ("no-screen", "That Mac has no display. Connect one, or a display dummy plug.")
        }
        fields["available"] = .bool(problem == nil)
        if let problem {
            fields["unavailable"] = .string(problem.0)
            fields["message"] = .string(problem.1)
        }
        return .object(fields)
    }

    public static func displays(_ displays: [RemoteDisplayInfo], current: String) -> JSON {
        ["t": "displays", "displays": .array(displays.map(\.json)), "display": .string(current)]
    }

    public static func state(_ state: RemoteState) -> JSON {
        ["t": "state", "locked": .bool(state.locked), "secure": .bool(state.secure), "asleep": .bool(state.asleep)]
    }

    public static func cursor(x: Double, y: Double, visible: Bool, image: String?) -> JSON {
        var fields: [String: JSON] = ["t": "cursor", "x": JSON(x), "y": JSON(y), "visible": .bool(visible)]
        if let image { fields["image"] = .string(image) }
        return .object(fields)
    }

    public static func cursorImage(id: String, png: Data, width: Double, height: Double, hotX: Double, hotY: Double) -> JSON {
        [
            "t": "cursor-image", "id": .string(id), "png": .string(png.base64EncodedString()),
            "width": JSON(width), "height": JSON(height), "hotX": JSON(hotX), "hotY": JSON(hotY),
        ]
    }

    public static func answer(_ type: String, id: Int, _ outcome: RemoteOutcome) -> JSON {
        var fields: [String: JSON] = ["t": .string(type), "id": JSON(id), "ok": .bool(outcome.ok)]
        if let message = outcome.message { fields["message"] = .string(message) }
        return .object(fields)
    }

    /// Nil: the picture is back.
    public static func stalled(_ message: String?) -> JSON {
        var fields: [String: JSON] = ["t": "stalled"]
        if let message { fields["message"] = .string(message) }
        return .object(fields)
    }

    public static func fatal(_ message: String) -> JSON { ["t": "fatal", "message": .string(message)] }
}

public struct RemoteState: Equatable {
    public var locked: Bool
    public var secure: Bool
    public var asleep: Bool

    public init(locked: Bool, secure: Bool = false, asleep: Bool = false) {
        self.locked = locked
        self.secure = secure
        self.asleep = asleep
    }
}

public struct RemoteOutcome: Equatable {
    public let ok: Bool
    public let message: String?

    public static let done = RemoteOutcome(ok: true, message: nil)
    public static func failed(_ message: String) -> RemoteOutcome { RemoteOutcome(ok: false, message: message) }
}

public enum RemoteRecord {
    public static func message(_ json: JSON) -> Data {
        let payload = Array(json.serialized().utf8)
        var out = Data(capacity: 5 + payload.count)
        out.append(2)
        out.append(bigEndian: UInt32(payload.count))
        out.append(contentsOf: payload)
        return out
    }

    /// One H.264 access unit with encodeRemoteVideo's header.
    public static func video(seq: UInt32, keyframe: Bool, time: UInt32, width: Int, height: Int, accessUnit: Data) -> Data {
        var out = Data(capacity: 21 + accessUnit.count)
        out.append(1)
        out.append(bigEndian: UInt32(16 + accessUnit.count))
        out.append(contentsOf: [1, keyframe ? 1 : 0, 0, 0])
        out.append(bigEndian: seq)
        out.append(bigEndian: time)
        out.append(bigEndian: UInt16(clamping: width))
        out.append(bigEndian: UInt16(clamping: height))
        out.append(accessUnit)
        return out
    }
}

extension Data {
    mutating func append<T: FixedWidthInteger>(bigEndian value: T) {
        Swift.withUnsafeBytes(of: value.bigEndian) { append(contentsOf: $0) }
    }
}

/// Splits a byte stream into lines. A line longer than `limit` is dropped whole.
public struct RemoteLines {
    private var pending: [UInt8] = []
    private var dropping = false
    private let limit: Int

    public init(limit: Int = 1 << 20) { self.limit = limit }

    public mutating func add(_ bytes: some Collection<UInt8>) -> [String] {
        var lines: [String] = []
        for part in bytes.split(separator: 0x0A, omittingEmptySubsequences: false).enumerated() {
            if part.offset > 0 {
                if !dropping, !pending.isEmpty { lines.append(String(decoding: pending, as: UTF8.self)) }
                pending.removeAll(keepingCapacity: true)
                dropping = false
            }
            if dropping { continue }
            pending.append(contentsOf: part.element)
            if pending.count > limit {
                pending.removeAll()
                dropping = true
            }
        }
        return lines
    }
}
