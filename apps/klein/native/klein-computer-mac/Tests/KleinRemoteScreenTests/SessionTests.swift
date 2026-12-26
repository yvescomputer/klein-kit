import AppKit
import Carbon
import CoreVideo
import XCTest
@testable import KleinComputerCore
@testable import KleinRemoteScreen

/// Takes notes instead of touching the Mac.
final class NotedMac: RemoteMac {
    private let mutex = NSLock()
    private var log_: [String] = []
    private var events_: [RemoteEvent] = []
    private func locked<T>(_ body: () -> T) -> T {
        mutex.lock()
        defer { mutex.unlock() }
        return body()
    }
    var log: [String] { locked { log_ } }
    var events: [RemoteEvent] { locked { events_ } }
    private func note(_ text: String) { locked { log_.append(text) } }

    var found = [NotedMac.display(1, x: 0, primary: true), NotedMac.display(2, x: 1920, primary: false)]
    var isLocked = false
    var isAsleep = false
    var isSecure = false
    /// Unlocks on Return, once the right password was typed.
    var password: String?
    var accessibility = true

    static func display(_ id: CGDirectDisplayID, x: Double, primary: Bool) -> MacDisplay {
        MacDisplay(id: id, info: RemoteDisplayInfo(
            id: "display-\(id)", name: "Display \(id)", frame: Rect(x: x, y: 0, width: 1920, height: 1080), scale: 2, primary: primary
        ))
    }

    func displays() -> [MacDisplay] { found }
    var locked: Bool { isLocked }
    var asleep: Bool { isAsleep }
    func secure(ask: Bool) -> Bool { isSecure }
    var onConsole: Bool { true }
    func post(_ event: RemoteEvent) {
        locked { events_.append(event) }
        if case .key(0x24, down: true, _, _, _) = event, let password, typed.hasSuffix(password) { isLocked = false }
    }
    var typed: String {
        String(decoding: events.flatMap { event -> [UInt16] in
            if case let .key(_, true, _, _, text) = event { return text ?? [] } else { return [] }
        }, as: UTF16.self)
    }
    var sinceKeyPress: Double { 0 }
    func holdAwake() { note("hold") }
    func wake() { note("wake"); isAsleep = false }
    func letSleep() { note("let go") }
    func lock() { note("lock"); isLocked = true }
    func layout(forText: Bool) -> RemoteLayout { .us }
    var changedInputSource: Bool { false }
    func restoreInputSource() {}
}

final class DrawnFrames: FrameSource {
    var onFrame: ((CVPixelBuffer, Double, Double) -> Void)?
    var onEnd: ((CaptureEnd) -> Void)?
    private(set) var targets: [CaptureTarget] = []
    private(set) var stops = 0
    var ends: CaptureEnd?
    var silent = false

    func start(_ target: CaptureTarget) {
        targets.append(target)
        if let ends { onEnd?(ends) } else if !silent { draw() }
    }
    func stop() { stops += 1 }
    func draw() {
        guard let target = targets.last else { return }
        onFrame?(testPicture(width: target.width, height: target.height, phase: targets.count), hostTime(), 1)
    }
}

/// Answers at once, unless told to hold on or to fail.
final class NotedEncoder: FrameEncoder {
    let width: Int
    let height: Int
    var outcome: EncodeOutcome?
    let takesQuantiser = true
    init(_ width: Int, _ height: Int) { (self.width, self.height) = (width, height) }
    func set(kbps: Int) {}
    func encode(_ picture: CVPixelBuffer, time: Double, keyframe: Bool, quantiser: Int, done: @escaping (EncodeOutcome) -> Void) {
        done(outcome ?? .frame(EncodedFrame(keyframe: keyframe, width: width, height: height, accessUnit: Data([0, 0, 0, 1, keyframe ? 0x65 : 0x41]))))
    }
}

final class SessionTests: XCTestCase {
    let mac = NotedMac()
    let source = DrawnFrames()
    private let lock = NSLock()
    private var messages_: [JSON] = []
    private var frames_: [RemoteFrame] = []
    private var endings_: [String?] = []
    var session: RemoteSession!

    struct RemoteFrame: Equatable {
        let seq: Int, keyframe: Bool, width: Int, height: Int
    }

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }
    var messages: [JSON] { locked { messages_ } }
    var frames: [RemoteFrame] { locked { frames_ } }
    var endings: [String?] { locked { endings_ } }

    func open(display: String? = nil, viewOnly: Bool = false, nested: Bool = false, relock: Bool = false) {
        session = RemoteSession(
            mac: mac, source: source, makeEncoder: { width, height, _, _ in NotedEncoder(width, height) }, releaseGuard: nil,
            display: display, viewOnly: viewOnly, nested: nested, relock: relock,
            send: { message in self.locked { self.messages_.append(message) } },
            sendFrame: { record in
                let bytes = [UInt8](record)
                self.locked {
                    self.frames_.append(RemoteFrame(
                        seq: Int(bytes[12]), keyframe: bytes[6] == 1, width: Int(bytes[17]) << 8 | Int(bytes[18]), height: Int(bytes[19]) << 8 | Int(bytes[20])
                    ))
                }
            },
            ended: { message in self.locked { self.endings_.append(message) } }
        )
        session.start()
    }

    override func tearDown() { session?.finish() }

    func say(_ line: String) throws { session.handle(try XCTUnwrap(RemoteCommand.parse(line), line)) }

    func eventually(_ what: String, within seconds: Double = 5, _ condition: () -> Bool) {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if condition() { return }
            usleep(5_000)
        }
        XCTFail("never happened: \(what)")
    }

    func last(_ type: String) -> JSON? { messages.last { $0["t"]?.string == type } }

    func testFramesComeOnlyForCreditsAndAtTheViewersSize() throws {
        open()
        try say(#"{"t":"view","width":1206,"height":1000}"#)
        eventually("a capture at the viewer's size") { source.targets.last?.width == 1206 }
        usleep(50_000)
        XCTAssertEqual(frames, [])
        try say(#"{"t":"credit","n":1}"#)
        eventually("a frame") { frames.count == 1 }
        XCTAssertEqual(frames[0], RemoteFrame(seq: 1, keyframe: true, width: 1206, height: 678))
        for _ in 0..<5 { source.draw() }
        usleep(50_000)
        XCTAssertEqual(frames.count, 1)
        // Five changes, one credit: the newest, once.
        try say(#"{"t":"credit","n":1}"#)
        eventually("another") { frames.count == 2 }
        XCTAssertFalse(frames[1].keyframe)
    }

    func testAStillScreenIsPolishedThenQuietAndRefreshBringsAKeyframe() throws {
        open()
        try say(#"{"t":"credit","n":8}"#)
        eventually("a frame and its polish") { frames.count >= 2 }
        usleep(700_000)
        let count = frames.count
        XCTAssertLessThanOrEqual(count, 4)
        XCTAssertEqual(frames.filter(\.keyframe).count, 1)
        usleep(400_000)
        XCTAssertEqual(frames.count, count)
        try say(#"{"t":"refresh"}"#)
        eventually("a keyframe of a still screen") { frames.count > count && frames[count].keyframe }
    }

    func testAnotherDisplayStartsWithAKeyframeAndMovesThePointerThere() throws {
        open()
        try say(#"{"t":"credit","n":20}"#)
        eventually("the first display") { !frames.isEmpty }
        try say(#"{"t":"display","id":"display-2"}"#)
        eventually("the second") { source.targets.last?.display == 2 && frames.filter(\.keyframe).count == 2 }
        XCTAssertEqual(last("displays")?["display"], "display-2")
        try say(#"{"t":"move","x":0.5,"y":0.5}"#)
        eventually("a move") { mac.events.contains(.mouse(.move, .left, x: 2880, y: 540, clicks: 0, flags: 0)) }
        // Unplugged: back to the one that's left.
        mac.found.removeLast()
        eventually("the first again") { source.targets.last?.display == 1 }
        XCTAssertEqual(last("displays")?["display"], "display-1")
    }

    func testChangesOfTheMacsStateAreTold() {
        open()
        eventually("the first state") { last("state") != nil }
        XCTAssertEqual(last("state"), ["t": "state", "locked": false, "secure": false, "asleep": false])
        mac.isSecure = true
        eventually("a password field") { last("state")?["secure"] == true }
        let captures = source.targets.count
        mac.isLocked = true
        eventually("the lock") { last("state")?["locked"] == true }
        eventually("a fresh picture of it") { source.targets.count > captures }
    }

    func testAnAsleepMacIsWokenByWhoControlsItNotByWhoLooks() {
        mac.isAsleep = true
        open(viewOnly: true)
        eventually("the state") { last("state")?["asleep"] == true }
        XCTAssertFalse(mac.log.contains("wake"))
        session.finish()
        mac.isAsleep = true
        open()
        eventually("waking") { mac.log.contains("wake") }
    }

    func testViewOnlyTouchesNothing() throws {
        open(viewOnly: true)
        for line in [
            #"{"t":"move","x":0.5,"y":0.5}"#, #"{"t":"key","code":"KeyA","down":true}"#, #"{"t":"text","id":1,"text":"a"}"#,
            #"{"t":"lock"}"#, #"{"t":"unlock","id":2,"password":"x"}"#, #"{"t":"release"}"#,
        ] { try say(line) }
        usleep(100_000)
        XCTAssertEqual(mac.events, [])
        XCTAssertEqual(mac.log, ["hold"])
    }

    func testTextIsTypedInOrderAndAnswered() throws {
        open()
        eventually("a display") { last("displays") != nil }
        try say(#"{"t":"text","id":5,"text":"Hé1!","enter":true,"secret":true}"#)
        try say(#"{"t":"key","code":"Tab","down":true}"#)
        try say(#"{"t":"key","code":"Tab","down":false}"#)
        eventually("the tab") { mac.events.last == .key(0x30, down: false, repeated: false, flags: 0, text: nil) }
        XCTAssertEqual(mac.typed, "Hé1!")
        XCTAssertEqual(last("typed"), ["t": "typed", "id": 5, "ok": true])
        mac.accessibility = false
        try say(#"{"t":"text","id":6,"text":"x"}"#)
        eventually("the refusal") { last("typed")?["ok"] == false }
        XCTAssertEqual(mac.typed, "Hé1!")
    }

    func testAHeldKeyRepeatsUntilReleased() throws {
        open()
        eventually("a display") { last("displays") != nil }
        let began = Date()
        try say(#"{"t":"key","code":"Backspace","down":true}"#)
        func repeats() -> Int { mac.events.filter { $0 == .key(0x33, down: true, repeated: true, flags: 0, text: nil) }.count }
        eventually("five repeats") { repeats() >= 5 }
        let took = Date().timeIntervalSince(began)
        XCTAssertGreaterThan(took, 0.4 + 4 * 0.035 - 0.02)
        // Generous, for a busy build machine.
        XCTAssertLessThan(took, 1.2)
        try say(#"{"t":"release"}"#)
        eventually("the key up") { mac.events.last == .key(0x33, down: false, repeated: false, flags: 0, text: nil) }
        let count = mac.events.count
        usleep(500_000)
        XCTAssertEqual(mac.events.count, count)
    }

    func testTheEndLetsGoOfEverythingAndStopsLongTyping() throws {
        open()
        eventually("a display") { last("displays") != nil }
        try say(#"{"t":"key","code":"MetaLeft","down":true}"#)
        try say(#"{"t":"button","button":"left","down":true,"x":0.1,"y":0.1,"clicks":1}"#)
        try say(#"{"t":"text","id":1,"text":"\#(String(repeating: "A", count: 4000))"}"#)
        eventually("typing") { mac.events.count > 20 }
        let began = Date()
        session.finish()
        XCTAssertLessThan(Date().timeIntervalSince(began), 0.5)
        XCTAssertEqual(mac.events.suffix(2), [.mouse(.up, .left, x: 192, y: 108, clicks: 1, flags: 0x10_0008), .modifier(0x37, flags: 0)])
        XCTAssertEqual(last("typed")?["ok"], false)
        XCTAssertEqual(mac.log.last, "let go")
        let count = mac.events.count
        try say(#"{"t":"key","code":"KeyA","down":true}"#)
        usleep(50_000)
        XCTAssertEqual(mac.events.count, count)
    }

    func testALockedMacIsUnlockedAndLockedAgainAfterwards() throws {
        mac.isLocked = true
        mac.password = "open sesame"
        open()
        try say(#"{"t":"unlock","id":3,"password":"open sesame"}"#)
        eventually("the unlock") { last("unlocked") != nil }
        XCTAssertEqual(last("unlocked"), ["t": "unlocked", "id": 3, "ok": true])
        eventually("the state") { last("state")?["locked"] == false }
        XCTAssertFalse(messages.contains { $0.serialized().contains("sesame") })
        session.finish()
        XCTAssertTrue(mac.isLocked)
        XCTAssertTrue(mac.log.contains("lock"))
    }

    /// What the phone sends by itself, and looking around, unlock nothing: whoever did is at the Mac.
    func testAMacUnlockedByWhoSitsAtItStaysOpen() throws {
        mac.isLocked = true
        open()
        for line in [#"{"t":"wake"}"#, #"{"t":"move","x":0.5,"y":0.5}"#, #"{"t":"release"}"#] { try say(line) }
        eventually("a move") { !mac.events.isEmpty }
        mac.isLocked = false
        // Too late to have unlocked it.
        try say(#"{"t":"text","id":1,"text":"hi"}"#)
        eventually("typing") { last("typed")?["ok"] == true }
        session.finish()
        XCTAssertFalse(mac.log.contains("lock"))
        XCTAssertFalse(mac.isLocked)
    }

    func testAnythingDoneAtTheLockScreenLocksTheMacAgain() throws {
        for line in [
            #"{"t":"key","code":"KeyA","down":true}"#, #"{"t":"text","id":1,"text":"a","enter":true}"#,
            #"{"t":"button","button":"left","down":true,"x":0.5,"y":0.5,"clicks":1}"#, #"{"t":"scroll","dx":0,"dy":9}"#,
        ] {
            mac.isLocked = true
            open()
            let (before, locks) = (mac.events.count, mac.log.filter { $0 == "lock" }.count)
            try say(line)
            eventually("the input") { mac.events.count > before }
            mac.isLocked = false
            session.finish()
            XCTAssertEqual(mac.log.filter { $0 == "lock" }.count, locks + 1, line)
        }
    }

    func testASessionTakenOverPassesTheLockOn() throws {
        mac.isLocked = true
        open()
        try say(#"{"t":"key","code":"KeyA","down":true}"#)
        eventually("the key") { !mac.events.isEmpty }
        mac.isLocked = false
        session.finish(relock: false)
        XCTAssertFalse(mac.log.contains("lock"))
        open(relock: true)
        session.finish()
        XCTAssertTrue(mac.log.contains("lock"))
    }

    func testAMacThatWasOpenStaysOpen() {
        open()
        eventually("a display") { last("displays") != nil }
        session.finish()
        XCTAssertFalse(mac.log.contains("lock"))
    }

    func testLockedOrAsleepWithoutAPictureIsNotAFailure() {
        mac.isLocked = true
        source.ends = .failed
        open()
        eventually("why there's no picture") { last("stalled")?["message"] != nil }
        XCTAssertEqual(last("stalled")?["message"], .string(RemoteSession.lockScreenHidden))
        usleep(300_000)
        XCTAssertEqual(endings.count, 0)
        source.ends = nil
        mac.isLocked = false
        eventually("the picture again") { last("stalled") == ["t": "stalled"] }
    }

    func testACaptureThatFailsIsRetriedAndOneStoppedAtTheMacIsNot() {
        source.ends = .failed
        open()
        eventually("a few tries") { source.targets.count >= 3 }
        XCTAssertEqual(endings.count, 0)
        source.ends = nil
        eventually("a picture", within: 4) { last("stalled") == nil || last("stalled") == ["t": "stalled"] }
        source.onEnd?(.stopped)
        eventually("the end") { endings == [RemoteSession.stoppedThere] }
    }

    func testAFailingEncoderGivesUp() {
        let failed = expectation(description: "gives up")
        failed.assertForOverFulfill = false
        let broken = VideoPipeline(makeEncoder: { width, height, _, _ in
            let encoder = NotedEncoder(width, height)
            encoder.outcome = .failed
            return encoder
        }, send: { _ in XCTFail("sent a frame") }, failed: { failed.fulfill() })
        broken.credit(4)
        broken.add(testPicture(width: 64, height: 64, phase: 0), time: 1, changed: 1)
        wait(for: [failed], timeout: 5)
    }

    func testAReaderThatWentAwayIsNoticed() {
        var ends: [Int32] = [0, 0]
        XCTAssertEqual(pipe(&ends), 0)
        let writer = RecordWriter(descriptor: ends[1])
        let broken = expectation(description: "notices")
        writer.onBroken = { broken.fulfill() }
        writer.send(["t": "stalled"])
        writer.flush(within: 1)
        var bytes = [UInt8](repeating: 0, count: 64)
        XCTAssertEqual(read(ends[0], &bytes, 64), 20)
        close(ends[0])
        writer.send(["t": "stalled"])
        writer.send(["t": "stalled"])
        wait(for: [broken], timeout: 2)
        close(ends[1])
    }
}

/// Events are made and looked at here, never posted.
final class EventTests: XCTestCase {
    let poster = EventPoster()

    func testMouseEvents() throws {
        _ = poster.make(.mouse(.move, .left, x: 10, y: 10, clicks: 0, flags: 0))
        let drag = try XCTUnwrap(poster.make(.mouse(.drag, .right, x: 13, y: 8, clicks: 1, flags: 0x2_0002)))
        XCTAssertEqual(drag.type, .rightMouseDragged)
        XCTAssertEqual(drag.location, CGPoint(x: 13, y: 8))
        XCTAssertEqual([drag.getIntegerValueField(.mouseEventDeltaX), drag.getIntegerValueField(.mouseEventDeltaY)], [3, -2])
        XCTAssertTrue(drag.flags.contains(.maskShift))
        let down = try XCTUnwrap(poster.make(.mouse(.down, .middle, x: 1, y: 1, clicks: 3, flags: 0)))
        XCTAssertEqual(down.type, .otherMouseDown)
        XCTAssertEqual(down.getIntegerValueField(.mouseEventClickState), 3)
        XCTAssertEqual(down.getIntegerValueField(.mouseEventButtonNumber), 2)
        XCTAssertFalse(down.flags.contains(.maskCommand))
    }

    func testScrollEventsLookLikeATrackpads() throws {
        let scroll = try XCTUnwrap(poster.make(.scroll(dx: 2, dy: 7, phase: 2, momentum: 0, flags: 0)))
        XCTAssertEqual(scroll.getIntegerValueField(.scrollWheelEventPointDeltaAxis1), -7)
        XCTAssertEqual(scroll.getIntegerValueField(.scrollWheelEventPointDeltaAxis2), -2)
        XCTAssertEqual(scroll.getIntegerValueField(.scrollWheelEventIsContinuous), 1)
        let seen = try XCTUnwrap(NSEvent(cgEvent: scroll))
        XCTAssertTrue(seen.hasPreciseScrollingDeltas)
        XCTAssertEqual(seen.phase, .changed)
        XCTAssertEqual(seen.scrollingDeltaY, -7)
        let glide = try XCTUnwrap(poster.make(.scroll(dx: 0, dy: 1, phase: 0, momentum: 3, flags: 0)).flatMap(NSEvent.init(cgEvent:)))
        XCTAssertEqual(glide.momentumPhase, .ended)
        XCTAssertEqual(glide.phase, [])
    }

    func testKeyEventsCarryTheirTextAndFlags() throws {
        for locked in [false, true] {
            let key = try XCTUnwrap(poster.make(.key(0x25, down: true, repeated: false, flags: 0x8_0020, text: Array("@".utf16)), locked: locked))
            let seen = try XCTUnwrap(NSEvent(cgEvent: key))
            XCTAssertEqual(seen.type, .keyDown)
            XCTAssertEqual(seen.keyCode, 0x25)
            XCTAssertEqual(seen.characters, "@")
            XCTAssertTrue(seen.modifierFlags.contains(.option))
        }
        let held = try XCTUnwrap(poster.make(.key(0x33, down: true, repeated: true, flags: 0, text: nil)).flatMap(NSEvent.init(cgEvent:)))
        XCTAssertTrue(held.isARepeat)
        let emoji = try XCTUnwrap(poster.make(.key(0, down: true, repeated: false, flags: 0, text: Array("👩‍👩‍👧".utf16))).flatMap(NSEvent.init(cgEvent:)))
        XCTAssertEqual(emoji.characters, "👩‍👩‍👧")
    }

    func testModifiersAreFlagChanges() throws {
        let down = try XCTUnwrap(poster.make(.modifier(0x36, flags: RemoteModifier.rightCommand.flags)))
        XCTAssertEqual(down.type, .flagsChanged)
        XCTAssertEqual(down.getIntegerValueField(.keyboardEventKeycode), 0x36)
        XCTAssertTrue(down.flags.contains(.maskCommand))
        let up = try XCTUnwrap(poster.make(.modifier(0x36, flags: 0)))
        XCTAssertEqual(up.type, .flagsChanged)
        XCTAssertFalse(up.flags.contains(.maskCommand))
    }

    func testMediaKeys() throws {
        let made = try XCTUnwrap(poster.make(.media(.playPause, down: true, repeated: false, flags: 0)).flatMap(NSEvent.init(cgEvent:)))
        XCTAssertEqual(made.type, .systemDefined)
        XCTAssertEqual(made.subtype.rawValue, 8)
        XCTAssertEqual(made.data1, 16 << 16 | 0xA00)
    }

    /// The layouts macOS ships, read without selecting any.
    func layout(_ id: String) throws -> RemoteLayout {
        let filter = [kTISPropertyInputSourceID as String: "com.apple.keylayout.\(id)"] as CFDictionary
        let found = TISCreateInputSourceList(filter, true)?.takeRetainedValue() as? [TISInputSource]
        let source = try XCTUnwrap(found?.first, id)
        return try XCTUnwrap(TypingLayout.layout(source, ascii: nil), id)
    }

    func testRealLayoutsTypeEverythingTheyCan() throws {
        let printable = (0x20..<0x7F).map { Character(Unicode.Scalar($0)) }
        for (id, dead) in [("US", ""), ("ABC", ""), ("German", "^`~"), ("French", "^`~"), ("USInternational-PC", "'\"^`~"), ("Dvorak", ""), ("British", "")] {
            let layout = try layout(id)
            let missing = printable.filter { layout.stroke(typing: $0) == nil }
            XCTAssertTrue(Set(missing).isSubset(of: Set(dead)), "\(id) lacks \(String(missing))")
        }
        let german = try layout("German")
        XCTAssertEqual(german.stroke(typing: "z"), RemoteStroke(keyCode: 0x10))
        XCTAssertEqual(german.stroke(typing: "@"), RemoteStroke(keyCode: 0x25, modifiers: .option))
        XCTAssertNil(german.stroke(typing: "^"))
        XCTAssertEqual(try layout("French").stroke(typing: "1"), RemoteStroke(keyCode: 0x12, modifiers: .shift))
        XCTAssertEqual(try layout("French").stroke(for: "1", position: 0, held: .command), RemoteStroke(keyCode: 0x53))
        XCTAssertEqual(try layout("French").stroke(typing: " "), RemoteStroke(keyCode: 0x31))
        // Command means Latin letters on a Russian keyboard, and QWERTY on this Dvorak.
        XCTAssertEqual(try layout("Russian").stroke(for: "c", position: 0, held: .command).keyCode, 0x08)
        XCTAssertEqual(try layout("DVORAK-QWERTYCMD").stroke(for: "c", position: 0, held: .command).keyCode, 0x08)
        XCTAssertEqual(try layout("Dvorak").stroke(for: "c", position: 0, held: .command).keyCode, 0x22)
    }
}
