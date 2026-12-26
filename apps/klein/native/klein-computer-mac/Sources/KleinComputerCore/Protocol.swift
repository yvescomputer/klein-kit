// The wire between Klein and the helper: one JSON object per line.
//
//   Klein -> helper   {"id": 7, "cmd": "click", "args": {...}}
//   helper -> Klein   {"id": 7, "ok": true, "result": {...}}
//                     {"id": 7, "ok": false, "error": {"code": "BACKGROUND_UNSUPPORTED", "message": "..."}}
//                     {"id": 7, "ok": false, "error": {"code": "APP_SUSPENDED", "message": "...", "data": {"pid": 412, ...}}}
//   Klein -> helper   {"cancel": 7}   (Stop: end request 7 at the next safe point; never answered itself)
//
// Since protocol 2, any action's result may carry "note": one or more
// sentences about what happened around it (Klein waited for the user to
// pause, gave the focus back), for the agent.
//
// The helper answers every request exactly once, in order. A line it cannot
// parse gets an answer with id null. Klein writes a request only once the
// one before is answered, so a cancel is the only line that comes while the
// helper works on one; it still answers a cancelled request.

public let protocolVersion = 2

/// Typed failures. The names match Klein Computer's error codes, so Klein
/// passes them to the agent unchanged.
public enum ErrorCode: String, CaseIterable {
    case invalidArgument = "INVALID_ARGUMENT"
    case unknownCommand = "UNKNOWN_COMMAND"
    case noSuchApp = "NO_SUCH_APP"
    case noSuchWindow = "NO_SUCH_WINDOW"
    case staleElement = "STALE_ELEMENT"
    case appBlocked = "APP_BLOCKED"
    /// An app Klein suspended (protocol 1 did, when an action took the user's
    /// focus) and the user has not resumed; nothing reaches it until then. The
    /// error's data carries { pid, app_id, reason }, so Klein can keep the
    /// suspension across helper restarts and offer Resume. Protocol 2 never
    /// suspends on its own: it gives the focus back and adds a `note`.
    case appSuspended = "APP_SUSPENDED"
    case backgroundUnsupported = "BACKGROUND_UNSUPPORTED"
    case handoffRequired = "HANDOFF_REQUIRED"
    case permissionRequired = "PERMISSION_REQUIRED"
    case timeout = "TIMEOUT"
    case failed = "FAILED"
}

public struct HelperError: Error, Equatable, CustomStringConvertible {
    public let code: ErrorCode
    public let message: String
    /// Structured details Klein acts on (APP_SUSPENDED: pid, app_id, reason). Sent only when not empty.
    public let data: [String: JSON]

    public init(_ code: ErrorCode, _ message: String, data: [String: JSON] = [:]) {
        self.code = code
        self.message = message
        self.data = data
    }

    public var description: String { "\(code.rawValue): \(message)" }

    public static func invalid(_ message: String) -> HelperError { HelperError(.invalidArgument, message) }
}

public struct Request: Equatable {
    public let id: JSON
    public let command: String
    public let args: [String: JSON]

    /// Parses one request line.
    public static func parse(_ line: String) throws -> Request {
        let value: JSON
        do {
            value = try JSON.parse(line)
        } catch {
            throw HelperError.invalid("request is not JSON: \(error)")
        }
        guard case let .object(fields) = value else { throw HelperError.invalid("a request must be an object") }
        let id = fields["id"] ?? .null
        switch id {
        case .number, .string: break
        default: throw HelperError.invalid("a request needs an id (number or string)")
        }
        guard let command = fields["cmd"]?.string, !command.isEmpty, command.count <= 64 else {
            throw HelperError.invalid("a request needs a cmd")
        }
        let args: [String: JSON]
        switch fields["args"] {
        case nil, .some(.null): args = [:]
        case let .some(.object(object)): args = object
        default: throw HelperError.invalid("args must be an object")
        }
        return Request(id: id, command: command, args: args)
    }

    public init(id: JSON, command: String, args: [String: JSON] = [:]) {
        self.id = id
        self.command = command
        self.args = args
    }
}

public enum Response {
    public static func ok(_ id: JSON, _ result: JSON) -> String {
        JSON.object(["id": id, "ok": true, "result": result]).serialized()
    }

    public static func failure(_ id: JSON, _ error: HelperError) -> String {
        var fields: [String: JSON] = ["code": .string(error.code.rawValue), "message": .string(error.message)]
        if !error.data.isEmpty { fields["data"] = .object(error.data) }
        return JSON.object(["id": id, "ok": false, "error": .object(fields)]).serialized()
    }
}

/// Typed access to a request's arguments, with errors the agent can act on.
public struct Args {
    public let values: [String: JSON]

    public init(_ values: [String: JSON]) { self.values = values }

    public func has(_ key: String) -> Bool {
        if let value = values[key], !value.isNull { return true }
        return false
    }

    public func string(_ key: String, maxLength: Int = 100_000) throws -> String? {
        guard let value = values[key], !value.isNull else { return nil }
        guard let text = value.string else { throw HelperError.invalid("\(key) must be a string") }
        guard text.count <= maxLength else { throw HelperError.invalid("\(key) is longer than \(maxLength) characters") }
        return text
    }

    public func requiredString(_ key: String, maxLength: Int = 100_000) throws -> String {
        guard let text = try string(key, maxLength: maxLength) else { throw HelperError.invalid("\(key) is required") }
        return text
    }

    public func int(_ key: String, min: Int = Int.min, max: Int = Int.max) throws -> Int? {
        guard let value = values[key], !value.isNull else { return nil }
        guard let number = value.int else { throw HelperError.invalid("\(key) must be a whole number") }
        guard number >= min, number <= max else { throw HelperError.invalid("\(key) must be between \(min) and \(max)") }
        return number
    }

    public func requiredInt(_ key: String, min: Int = Int.min, max: Int = Int.max) throws -> Int {
        guard let number = try int(key, min: min, max: max) else { throw HelperError.invalid("\(key) is required") }
        return number
    }

    public func double(_ key: String) throws -> Double? {
        guard let value = values[key], !value.isNull else { return nil }
        guard let number = value.number else { throw HelperError.invalid("\(key) must be a number") }
        return number
    }

    public func bool(_ key: String) throws -> Bool? {
        guard let value = values[key], !value.isNull else { return nil }
        guard let flag = value.bool else { throw HelperError.invalid("\(key) must be true or false") }
        return flag
    }

    public func strings(_ key: String, maxItems: Int = 64, maxLength: Int = 8192) throws -> [String]? {
        guard let value = values[key], !value.isNull else { return nil }
        guard let items = value.array else { throw HelperError.invalid("\(key) must be an array of strings") }
        guard items.count <= maxItems else { throw HelperError.invalid("\(key) has more than \(maxItems) items") }
        return try items.map { item in
            guard let text = item.string, text.count <= maxLength else {
                throw HelperError.invalid("\(key) must be an array of strings of at most \(maxLength) characters")
            }
            return text
        }
    }

    /// Apps Klein keeps suspended across helper restarts: [{"pid": 412, "reason": "..."}].
    public func suspensions(_ key: String) throws -> [Int32: String] {
        guard let value = values[key], !value.isNull else { return [:] }
        let invalid = HelperError.invalid("\(key) must be an array of {pid, reason}")
        guard let items = value.array, items.count <= 256 else { throw invalid }
        var out: [Int32: String] = [:]
        for item in items {
            guard item.object != nil, let pid = item["pid"]?.int, pid > 0, pid <= Int(Int32.max) else { throw invalid }
            let reason = item["reason"]?.string.map { String($0.prefix(500)) }
            out[Int32(pid)] = reason ?? "an earlier action took the user's focus"
        }
        return out
    }

    /// A window id: the CGWindowID Klein got from list_windows.
    public func windowId() throws -> UInt32 {
        let id = try requiredInt("window_id", min: 1, max: Int(UInt32.max))
        return UInt32(id)
    }

    /// An element id from the window's latest get_window_state, "e12" or 12.
    public func element() throws -> Int? {
        guard let value = values["element"], !value.isNull else { return nil }
        if let number = value.int, number >= 0 { return number }
        if let text = value.string, text.hasPrefix("e"), let number = Int(text.dropFirst()), number >= 0 { return number }
        throw HelperError.invalid("element must be an element id like \"e12\" from get_window_state")
    }
}
