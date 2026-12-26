import XCTest
@testable import KleinComputerCore
@testable import KleinRemoteScreen

/// The process as Klein runs it, on a made-up Mac (Tests/RemoteScreenRehearsal): started twice over by the
/// disclaim, spoken to over its pipes, and killed at either end.
final class ProcessTests: XCTestCase {
    var folder: URL!
    var process: Process!
    var stdin = Pipe()
    var stdout = Pipe()
    private let lock = NSLock()
    private var bytes = Data()
    private var closed = false

    override func setUpWithError() throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("rehearsal-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDown() {
        if process?.isRunning == true { process.terminate() }
        try? FileManager.default.removeItem(at: folder)
    }

    func open(_ arguments: [String] = []) throws {
        process = Process()
        process.executableURL = Bundle(for: ProcessTests.self).bundleURL.deletingLastPathComponent().appendingPathComponent("remote-screen-rehearsal")
        process.arguments = ["--remote-screen"] + arguments
        process.environment = ProcessInfo.processInfo.environment.merging(["REHEARSAL": folder.path]) { $1 }
        process.standardInput = stdin
        process.standardOutput = stdout
        stdout.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            self.lock.lock()
            if data.isEmpty { self.closed = true; handle.readabilityHandler = nil } else { self.bytes.append(data) }
            self.lock.unlock()
        }
        try process.run()
    }

    func say(_ line: String) { stdin.fileHandleForWriting.write(Data((line + "\n").utf8)) }

    /// Whole records so far.
    var records: [(kind: UInt8, payload: Data)] {
        lock.lock()
        let bytes = [UInt8](self.bytes)
        lock.unlock()
        var out: [(UInt8, Data)] = []
        var at = 0
        while at + 5 <= bytes.count {
            let length = bytes[at + 1..<at + 5].reduce(0) { $0 << 8 | Int($1) }
            guard at + 5 + length <= bytes.count else { break }
            out.append((bytes[at], Data(bytes[at + 5..<at + 5 + length])))
            at += 5 + length
        }
        return out
    }
    var messages: [JSON] { records.filter { $0.kind == 2 }.compactMap { try? JSON.parse(String(decoding: $0.payload, as: UTF8.self)) } }
    var frames: [Data] { records.filter { $0.kind == 1 }.map(\.payload) }

    /// "<pid> <event>" lines, the pid the helper's own or its guard's.
    var log: [(pid: pid_t, event: String)] {
        let text = (try? String(contentsOf: folder.appendingPathComponent("log"), encoding: .utf8)) ?? ""
        return text.split(separator: "\n").map { line in
            let parts = line.split(separator: " ", maxSplits: 1)
            return (pid_t(parts[0])!, String(parts[1]))
        }
    }

    func eventually(_ what: String, within seconds: Double = 8, _ condition: () -> Bool) {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if condition() { return }
            usleep(10_000)
        }
        XCTFail("never happened: \(what); log: \(log.map(\.event).suffix(8))")
    }

    /// Starts a session with a chord, a letter and a button held down.
    func holdThings() throws -> pid_t {
        try open()
        say(#"{"t":"start","viewOnly":false,"nested":false}"#)
        say(#"{"t":"key","code":"MetaLeft","down":true}"#)
        say(#"{"t":"key","code":"Backspace","down":true}"#)
        say(#"{"t":"button","button":"left","down":true,"x":0.5,"y":0.5,"clicks":1}"#)
        eventually("things held") { log.contains { $0.event == "mouse left down" } && log.contains { $0.event == "modifier 55 down" } }
        return try XCTUnwrap(log.first).pid
    }

    func checkReleased(by who: String, _ expected: (pid_t) -> Bool) {
        eventually("everything let go of") {
            Set(log.map(\.event)).isSuperset(of: ["key 51 up", "mouse left up", "modifier 55 up"])
        }
        XCTAssertTrue(log.filter { $0.event.hasSuffix(" up") }.allSatisfy { expected($0.pid) }, who)
        // And nothing starts again.
        let count = log.count
        usleep(300_000)
        XCTAssertEqual(log.count, count)
    }

    func testASessionFromStartToStop() throws {
        try open()
        say(#"{"t":"start","viewOnly":false,"nested":false}"#)
        say(#"{"t":"view","width":1206,"height":900,"fps":60}"#)
        eventually("the first messages") { messages.count >= 3 }
        XCTAssertEqual(messages.first?["t"], "status")
        XCTAssertEqual(messages.first?["available"], true)
        XCTAssertEqual(frames.count, 0)
        // Acks as they come, two on their way, as ScreenHost does it.
        say(#"{"t":"credit","n":2}"#)
        var acked = 0
        let began = Date()
        while Date().timeIntervalSince(began) < 2 {
            let count = frames.count
            if count > acked {
                say(#"{"t":"credit","n":\#(count - acked)}"#)
                acked = count
            }
            usleep(2_000)
        }
        let decoder = Decoder()
        for (index, frame) in frames.enumerated() {
            XCTAssertEqual(Int(frame[7]), (index + 1) & 0xFF)
            let picture = try decoder.decode(Data(frame.dropFirst(16)))
            XCTAssertEqual([CVPixelBufferGetWidth(picture), CVPixelBufferGetHeight(picture)], [1206, 754])
        }
        // 115 on an M6; a build machine without a video encoder is slower.
        XCTAssertGreaterThan(frames.count, 20)
        let sent = frames.count, bytes = frames.reduce(0) { $0 + $1.count }
        print("polish: process: \(sent) frames in 2 s, \(bytes / 1024) KB")
        say(#"{"t":"stop"}"#)
        let stopping = Date()
        process.waitUntilExit()
        XCTAssertEqual(process.terminationStatus, 0)
        XCTAssertLessThan(Date().timeIntervalSince(stopping), 1)
        eventually("the end of its output") { lock.lock(); defer { lock.unlock() }; return closed }
    }

    func testStatusIsOneRecord() throws {
        try open(["--status"])
        process.waitUntilExit()
        eventually("the status") { records.count == 1 }
        XCTAssertEqual(messages.first?["t"], "status")
        XCTAssertEqual(process.terminationStatus, 0)
    }

    func testTheEndOfItsInputLetsGo() throws {
        let helper = try holdThings()
        try stdin.fileHandleForWriting.close()
        checkReleased(by: "the helper") { $0 == helper }
        process.waitUntilExit()
        XCTAssertEqual(process.terminationStatus, 0)
    }

    func testTerminatingItLetsGo() throws {
        let helper = try holdThings()
        process.terminate()
        checkReleased(by: "the helper") { $0 == helper }
        process.waitUntilExit()
    }

    func testAReaderThatGoesAwayLetsGo() throws {
        let helper = try holdThings()
        stdout.fileHandleForReading.readabilityHandler = nil
        try stdout.fileHandleForReading.close()
        say(#"{"t":"credit","n":20}"#)
        checkReleased(by: "the helper") { $0 == helper }
    }

    func testKillingItsParentLetsGo() throws {
        let helper = try holdThings()
        XCTAssertNotEqual(helper, process.processIdentifier)
        kill(process.processIdentifier, SIGKILL)
        checkReleased(by: "the helper") { $0 == helper }
    }

    func testKillingTheHelperItselfLeavesItToTheGuard() throws {
        let helper = try holdThings()
        kill(helper, SIGKILL)
        checkReleased(by: "the guard") { $0 != helper }
    }

    func testAMacUnlockedFromAfarIsLockedAgainEvenIfTheHelperIsKilled() throws {
        FileManager.default.createFile(atPath: folder.appendingPathComponent("locked").path, contents: nil)
        try "open sesame".write(to: folder.appendingPathComponent("password"), atomically: true, encoding: .utf8)
        try open()
        say(#"{"t":"start","viewOnly":false,"nested":false}"#)
        say(#"{"t":"unlock","id":1,"password":"open sesame"}"#)
        eventually("the unlock") { messages.contains(["t": "unlocked", "id": 1, "ok": true]) }
        let locked = folder.appendingPathComponent("locked").path
        XCTAssertFalse(FileManager.default.fileExists(atPath: locked))
        kill(try XCTUnwrap(log.first).pid, SIGKILL)
        eventually("the lock") { FileManager.default.fileExists(atPath: locked) }
        // Whatever else it says, never the password.
        XCTAssertNil(bytes.range(of: Data("sesame".utf8)))
    }

    func testAPasswordStillBeingCheckedWhenTheSessionEndsLeavesTheMacLocked() throws {
        let locked = folder.appendingPathComponent("locked").path
        FileManager.default.createFile(atPath: locked, contents: nil)
        try open()
        say(#"{"t":"start","viewOnly":false,"nested":false}"#)
        say(#"{"t":"text","id":1,"text":"open sesame","enter":true}"#)
        eventually("the typing") { messages.contains(["t": "typed", "id": 1, "ok": true]) }
        say(#"{"t":"stop"}"#)
        process.waitUntilExit()
        XCTAssertFalse(log.contains { $0.event == "lock" })
        // Only now is it accepted.
        try FileManager.default.removeItem(atPath: locked)
        eventually("the lock") { FileManager.default.fileExists(atPath: locked) }
    }

    func testAMacUnlockedByWhoSitsAtItStaysOpenEvenIfTheHelperIsKilled() throws {
        let locked = folder.appendingPathComponent("locked").path
        FileManager.default.createFile(atPath: locked, contents: nil)
        try open()
        say(#"{"t":"start","viewOnly":false,"nested":false}"#)
        say(#"{"t":"wake"}"#)
        say(#"{"t":"move","x":0.5,"y":0.5}"#)
        eventually("a move") { log.contains { $0.event == "mouse left move" } }
        try FileManager.default.removeItem(atPath: locked)
        say(#"{"t":"key","code":"KeyA","down":true}"#)
        eventually("a key") { log.contains { $0.event == "key 0 down" } }
        kill(try XCTUnwrap(log.first).pid, SIGKILL)
        eventually("the key let go of by the guard") { log.contains { $0.event == "key 0 up" } }
        usleep(500_000)
        XCTAssertFalse(log.contains { $0.event == "lock" })
        XCTAssertFalse(FileManager.default.fileExists(atPath: locked))
    }
}
