// Klein's Stop for the request the helper is working on. Klein writes the
// next request only once the one before is answered, so the only lines that
// arrive while one runs are {"cancel": id}. A reader thread takes them at
// once (Cancellation.cancel) and hands every other line to the worker
// (RequestLines). The worker checks `isCancelled` before an action starts
// and between typed keys; an action already under way still gets its
// after-check, so a Stop never skips giving the user's focus back.

import Foundation

/// Shared by the reader and worker threads; every field is behind the lock.
public final class Cancellation: @unchecked Sendable {
    private let lock = NSLock()
    private var current: String?
    private var cancelled: Set<String> = []

    public init() {}

    /// The id a cancel line names, or nil when the line is not one.
    public static func id(in line: String) -> JSON? {
        guard let value = try? JSON.parse(line), case let .object(fields) = value, fields["cmd"] == nil else { return nil }
        switch fields["cancel"] {
        case let .some(.number(number)): return .number(number)
        case let .some(.string(text)): return .string(text)
        default: return nil
        }
    }

    /// Klein gave up on request `id`.
    public func cancel(_ id: JSON) {
        lock.lock()
        cancelled.insert(id.serialized())
        lock.unlock()
    }

    /// The worker starts request `id`. A cancel that came first still counts; older ones are dropped.
    public func begin(_ id: JSON) {
        let key = id.serialized()
        lock.lock()
        cancelled = cancelled.contains(key) ? [key] : []
        current = key
        lock.unlock()
    }

    /// The worker answered the request it began.
    public func end() {
        lock.lock()
        if let current { cancelled.remove(current) }
        current = nil
        lock.unlock()
    }

    /// Whether Klein cancelled the request being worked on.
    public var isCancelled: Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let current else { return false }
        return cancelled.contains(current)
    }
}

/// Request lines from the reader thread to the worker, in order (behind the condition's lock).
public final class RequestLines: @unchecked Sendable {
    private let condition = NSCondition()
    private var lines: [String] = []
    private var closed = false

    public init() {}

    public func push(_ line: String) {
        condition.lock()
        // Closed: stdin ended, or Klein is gone and nothing new may start.
        guard !closed else {
            condition.unlock()
            return
        }
        lines.append(line)
        condition.signal()
        condition.unlock()
    }

    /// stdin ended: the worker finishes what is left, then gets nil.
    public func close() {
        condition.lock()
        closed = true
        condition.broadcast()
        condition.unlock()
    }

    /// Klein is gone: what hasn't started never will (nobody reads its answer),
    /// and pop gives nil once the request under way has finished.
    public func abandon() {
        condition.lock()
        lines.removeAll()
        closed = true
        condition.broadcast()
        condition.unlock()
    }

    /// The next line, waiting for one; nil once closed and empty.
    public func pop() -> String? {
        condition.lock()
        defer { condition.unlock() }
        while lines.isEmpty, !closed { condition.wait() }
        return lines.isEmpty ? nil : lines.removeFirst()
    }
}
