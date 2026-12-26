import XCTest
@testable import KleinComputerCore

final class RemoteWireTests: XCTestCase {
    func testReadsScreenHostsMessages() {
        let lines: [(String, RemoteCommand)] = [
            (#"{"t":"start","display":"A","viewOnly":true,"nested":false}"#, .start(display: "A", viewOnly: true, nested: false, relock: false)),
            (#"{"t":"credit","n":2}"#, .credit(2)),
            (#"{"t":"bitrate","kbps":4000}"#, .bitrate(kbps: 4000)),
            (#"{"t":"view","width":1206,"height":2622,"fps":60}"#, .view(width: 1206, height: 2622, fps: 60)),
            (#"{"t":"move","x":0.5,"y":1.5}"#, .move(x: 0.5, y: 1)),
            (#"{"t":"button","button":"middle","down":true,"x":0,"y":0,"clicks":9}"#, .button(.middle, down: true, x: 0, y: 0, clicks: 3)),
            (#"{"t":"scroll","dx":0,"dy":-3.5,"phase":"momentum-end"}"#, .scroll(dx: 0, dy: -3.5, phase: .momentumEnd)),
            (#"{"t":"key","code":"KeyZ","down":false}"#, .key(code: "KeyZ", down: false)),
            (#"{"t":"text","id":7,"text":"p\u00e4ss\ud83d\ude42","enter":true,"secret":true}"#, .text(id: 7, text: "päss🙂", enter: true)),
            (#"{"t":"unlock","id":8,"password":"x"}"#, .unlock(id: 8, password: "x")),
            (#"{"t":"stop"}"#, .stop(relock: true)),
            (#"{"t":"stop","relock":false}"#, .stop(relock: false)),
        ]
        for (line, command) in lines { XCTAssertTrue(RemoteCommand.parse(line) == command, line) }
        for line in ["", "{", #"{"t":"nope"}"#, #"{"t":"move","x":1}"#, #"{"t":"unlock","id":1,"password":""}"#, #"{"t":"credit","n":0}"#] {
            XCTAssertNil(RemoteCommand.parse(line), line)
        }
    }

    func testPrintingACommandNeverShowsWhatWasTyped() {
        let command = RemoteCommand.unlock(id: 1, password: "hunter2")
        var dumped = ""
        dump(command, to: &dumped)
        for text in ["\(command)", String(reflecting: command), String(describing: [command]), dumped, "\(Optional(command) as Any)"] {
            XCTAssertFalse(text.contains("hunter2"), text)
        }
    }

    func testViewOnlySessionsOnlyLook() {
        let acts: [RemoteCommand] = [
            .move(x: 0, y: 0), .key(code: "KeyA", down: true), .text(id: 1, text: "", enter: false), .unlock(id: 1, password: "a"), .lock, .wake,
        ]
        for command in acts { XCTAssertFalse(command.onlyLooks) }
        for command in [RemoteCommand.credit(1), .refresh, .display("x"), .stop(relock: true)] { XCTAssertTrue(command.onlyLooks) }
    }

    func testRecordsMatchTheWire() {
        XCTAssertEqual(Array(RemoteRecord.message(["t": "stalled"])), [2, 0, 0, 0, 15] + Array(#"{"t":"stalled"}"#.utf8))
        XCTAssertEqual(
            Array(RemoteRecord.video(seq: 258, keyframe: true, time: 0x0102_0304, width: 1920, height: 1080, accessUnit: Data([9, 8]))),
            [1, 0, 0, 0, 18, 1, 1, 0, 0, 0, 0, 1, 2, 1, 2, 3, 4, 7, 128, 4, 56, 9, 8]
        )
    }

    func testLinesSurviveBeingCutAnywhere() {
        let bytes = Array("{\"a\":\"ä\"}\n\n{}\nrest".utf8)
        for size in 1...bytes.count {
            var lines = RemoteLines()
            var out: [String] = []
            for start in stride(from: 0, to: bytes.count, by: size) { out += lines.add(bytes[start..<min(start + size, bytes.count)]) }
            XCTAssertEqual(out, ["{\"a\":\"ä\"}", "{}"], "\(size)")
        }
        var lines = RemoteLines(limit: 4)
        XCTAssertEqual(lines.add(Array("toolong".utf8)), [])
        XCTAssertEqual(lines.add(Array("still\nok\n".utf8)), ["ok"])
    }

    func testStatusSaysWhatIsMissing() {
        let display = RemoteDisplayInfo(id: "A", name: "Studio Display", frame: Rect(x: 0, y: 0, width: 2560, height: 1440), scale: 2, primary: true)
        let fine = RemoteMessage.status(displays: [display], locked: true, accessibility: true, screenRecording: true)
        XCTAssertEqual(fine["available"], true)
        XCTAssertEqual(fine["locked"], true)
        XCTAssertNil(fine["unavailable"])
        XCTAssertEqual(fine["displays"]?.array?.first, ["id": "A", "name": "Studio Display", "width": 2560, "height": 1440, "scale": 2, "primary": true])
        let blind = RemoteMessage.status(displays: [display], locked: false, accessibility: true, screenRecording: false)
        XCTAssertEqual(blind["unavailable"], "permission")
        XCTAssertTrue(blind["message"]!.string!.contains("Screen Recording"))
        XCTAssertFalse(blind["message"]!.string!.contains("Accessibility"))
        XCTAssertEqual(RemoteMessage.status(displays: [display], locked: false, accessibility: false, screenRecording: true)["available"], false)
        XCTAssertEqual(
            RemoteMessage.status(displays: [display], locked: false, accessibility: false, screenRecording: true, viewOnly: true)["available"], true
        )
        XCTAssertEqual(RemoteMessage.status(displays: [], locked: false, accessibility: true, screenRecording: true)["unavailable"], "no-screen")
    }
}

final class RemoteVideoTests: XCTestCase {
    func size(_ width: Double, _ height: Double, _ scale: Double, in view: (Int, Int)) -> [Int] {
        let display = RemoteDisplayInfo(id: "", name: "", frame: Rect(x: 0, y: 0, width: width, height: height), scale: scale, primary: true)
        let size = RemoteSize.fit(display: display, view: (view.0, view.1))
        return [size.width, size.height]
    }

    func testThePictureFitsTheViewerAndIsNeverLargerThanTheDisplay() {
        XCTAssertEqual(size(1920, 1080, 2, in: (2868, 1320)), [2346, 1320])
        XCTAssertEqual(size(1920, 1080, 1, in: (9000, 9000)), [1920, 1080])
        XCTAssertEqual(size(1920, 1080, 2, in: (9000, 9000)), [3840, 2160])
        // A 6K display is more than H.264 decoders take.
        XCTAssertEqual(size(3008, 1692, 2, in: (9000, 9000)), [4096, 2304])
        XCTAssertEqual(size(1080, 1920, 2, in: (9000, 9000)), [2160, 3840])
        for width in 300...420 {
            let fitted = size(1512, 982, 2, in: (width, 1001))
            XCTAssertTrue(fitted.allSatisfy { $0 % 2 == 0 })
            XCTAssertLessThanOrEqual(fitted[0], width)
        }
    }

    func testAnIdleScreenSendsNothingAndASlowLinkSkipsPictures() {
        var pacer = FramePacer()
        XCTAssertEqual(pacer.next(now: 0), .idle)
        pacer.credit(2)
        XCTAssertEqual(pacer.next(now: 0), .idle)
        pacer.picture(now: 0)
        XCTAssertEqual(pacer.next(now: 0), .encode(keyframe: true))
        pacer.began(now: 0)
        pacer.picture(now: 0.01)
        // One at a time, so that the newest goes next.
        XCTAssertEqual(pacer.next(now: 0.01), .idle)
        pacer.picture(now: 0.02)
        pacer.sent(crisp: false)
        XCTAssertEqual(pacer.next(now: 0.02), .encode(keyframe: false))
        pacer.began(now: 0.02)
        pacer.sent(crisp: false)
        pacer.picture(now: 0.03)
        XCTAssertEqual(pacer.next(now: 0.03), .idle)
        pacer.credit(1)
        XCTAssertEqual(pacer.next(now: 0.5), .encode(keyframe: false))
        pacer.began(now: 0.5)
        pacer.sent(crisp: false)
        XCTAssertEqual(pacer.credits, 0)
    }

    func testStillTextIsPolishedUntilItsCrispAndThenLeftAlone() {
        var pacer = FramePacer()
        pacer.credit(9)
        pacer.picture(now: 0)
        pacer.began(now: 0)
        pacer.sent(crisp: false)
        XCTAssertEqual(pacer.next(now: 0.01), .wait(until: 0.08))
        XCTAssertEqual(pacer.next(now: 0.08), .encode(keyframe: false))
        pacer.began(now: 0.08)
        pacer.sent(crisp: false)
        XCTAssertEqual(pacer.next(now: 0.1), .wait(until: 0.25))
        pacer.began(now: 0.25)
        pacer.sent(crisp: true)
        XCTAssertEqual(pacer.next(now: 100), .idle)
        XCTAssertEqual(pacer.credits, 6)
        // Asked again, a still screen gives its picture once more.
        pacer.needKeyframe()
        XCTAssertEqual(pacer.next(now: 100), .encode(keyframe: true))
        // Not for ever, however little the encoder says.
        pacer.began(now: 100)
        pacer.sent(crisp: nil)
        pacer.credit(60)
        var frames = 0
        var now = 100.0
        while case let step = pacer.next(now: now), step != .idle {
            if case let .wait(until) = step { now = until } else { pacer.began(now: now); pacer.sent(crisp: nil); frames += 1 }
        }
        XCTAssertEqual(frames, 4)
    }

    func testQualityGoesByHowMuchChangedAndWhatTheLinkTakes() {
        let pixels = 1920 * 1080
        func bytes(_ quantiser: Int, _ changed: Double) -> Int { Int(0.18 * Double(pixels) * changed * pow(2, Double(30 - quantiser) / 9)) }
        for kbps in [2_000, 6_000, 40_000] {
            var quality = RemoteQuality()
            var now = 5.0
            func frame(_ changed: Double, keyframe: Bool = false) -> (quantiser: Int, seconds: Double) {
                let quantiser = quality.next(changed: changed, pixels: pixels, keyframe: keyframe, kbps: kbps, now: now)
                let size = bytes(quantiser, changed == 0 ? 0.2 : changed)
                quality.made(bytes: size, changed: changed, pixels: pixels, keyframe: keyframe, kbps: kbps)
                return (quantiser, Double(size) / Double(kbps * 125))
            }
            // The first picture is there in half a second at most, however slow the link.
            XCTAssertLessThan(frame(1, keyframe: true).seconds, 0.6, "\(kbps)")
            var steps = 0
            while !quality.crisp, steps < 20 {
                now += 0.25
                _ = frame(0)
                steps += 1
            }
            XCTAssertLessThanOrEqual(steps, kbps >= 6_000 ? 4 : 7, "\(kbps)")
            now += 1
            // One letter on a crisp page stays crisp; a new window doesn't get to clog the link.
            XCTAssertEqual(frame(0.001).quantiser, 22)
            XCTAssertLessThan(frame(1).seconds, 0.6)
        }
    }

    func testAVideoSettlesNearTheLinksRate() {
        let pixels = 1920 * 1080
        var quality = RemoteQuality()
        var total = 0
        for index in 0..<120 {
            let quantiser = quality.next(changed: 1, pixels: pixels, keyframe: index == 0, kbps: 20_000, now: Double(index) / 60)
            let bytes = Int(0.05 * Double(pixels) * pow(2, Double(30 - quantiser) / 9))
            quality.made(bytes: bytes, changed: 1, pixels: pixels, keyframe: index == 0, kbps: 20_000)
            if index >= 60 { total += bytes }
        }
        XCTAssertEqual(Double(total) / 60, 20_000 * 125 / 60, accuracy: 6_000)
    }

    func testADroppedFrameCostsNothingAndKeepsItsKeyframe() {
        var pacer = FramePacer()
        pacer.credit(1)
        pacer.picture(now: 0)
        pacer.began(now: 0)
        pacer.dropped(keyframe: true, now: 0)
        XCTAssertEqual(pacer.credits, 1)
        XCTAssertEqual(pacer.next(now: 0), .wait(until: 0.015))
        XCTAssertEqual(pacer.next(now: 0.02), .encode(keyframe: true))
    }

    func testAnnexB() {
        let avcc = Data([0, 0, 0, 2, 0x65, 1, 0, 0, 0, 1, 0x06])
        XCTAssertEqual(
            AnnexB.accessUnit(avcc: avcc, lengthSize: 4, parameterSets: [Data([0x67]), Data([0x68])]).map(Array.init),
            [0, 0, 0, 1, 0x67, 0, 0, 0, 1, 0x68, 0, 0, 0, 1, 0x65, 1, 0, 0, 0, 1, 0x06]
        )
        // A slice of something larger has its own indices.
        XCTAssertEqual(AnnexB.accessUnit(avcc: avcc[6...], lengthSize: 4, parameterSets: []).map(Array.init), [0, 0, 0, 1, 0x06])
        XCTAssertNil(AnnexB.accessUnit(avcc: avcc.dropLast(), lengthSize: 4, parameterSets: []))
        XCTAssertNil(AnnexB.accessUnit(avcc: Data([0, 0, 0, 9, 1]), lengthSize: 4, parameterSets: []))
    }

    func testRetriesEnd() {
        var retries = RemoteRetries()
        var total = 0.0
        while let delay = retries.next() { total += delay }
        XCTAssertLessThan(total, 30)
        retries.worked()
        XCTAssertNotNil(retries.next())
    }
}

final class RemotePointerTests: XCTestCase {
    let display = Rect(x: 100, y: 0, width: 1000, height: 500)

    func testOnlyOthersMovesAreNews() {
        var pointer = RemotePointer()
        func look(_ x: Double, _ y: Double, _ now: Double, image: String? = "a") -> JSON? { pointer.look(x: x, y: y, image: image, display: display, now: now) }
        XCTAssertEqual(look(600, 250, 0), ["t": "cursor", "x": 0.5, "y": 0.5, "visible": true, "image": "a"])
        XCTAssertNil(look(600, 250, 0.1))
        pointer.moved(x: 700, y: 250, now: 1)
        // Still where it was, as the move hasn't arrived; then there.
        XCTAssertNil(look(600, 250, 1.01))
        XCTAssertNil(look(700, 250, 1.02))
        XCTAssertNil(look(700, 250, 2))
        // Someone at the Mac moves it, back to where it was last reported even.
        XCTAssertEqual(look(600, 250, 3)?["x"], 0.5)
        // It changes shape under a finger that's still moving: the viewer keeps its position.
        pointer.moved(x: 350, y: 250, now: 4)
        XCTAssertEqual(look(600, 250, 4.01, image: "b"), ["t": "cursor", "x": 0.25, "y": 0.5, "visible": true, "image": "b"])
        XCTAssertNil(look(350, 250, 5, image: "b"))
        XCTAssertEqual(look(50, 250, 6, image: "b")?["visible"], false)
        pointer.forget()
        XCTAssertNotNil(look(50, 250, 6.1, image: "b"))
    }

    func testTheFarEdgeIsStillThisDisplay() {
        let info = RemoteDisplayInfo(id: "", name: "", frame: display, scale: 2, primary: false)
        let point = info.point(x: 1, y: 1)
        XCTAssertTrue(display.contains(x: point.x, y: point.y))
        XCTAssertEqual(point.x, 1099.5)
        XCTAssertEqual(info.point(x: 0, y: 0).x, 100)
    }
}

final class RemoteUnlockTests: XCTestCase {
    final class Screen: RemoteLockScreen {
        var locked = true
        var asleep = false
        var password = "open sesame"
        var wakesAfter = 0.0
        var clock = 0.0
        var opensAt: Double?
        var endsAt = Double.infinity
        var inputArrived = true
        var unlocksItself: Double?
        var log: [String] = []

        func wake() { log.append("wake") }
        func wait(_ seconds: Double) -> Bool {
            clock += seconds
            if clock >= wakesAfter { asleep = false }
            if let opensAt, clock >= opensAt { locked = false }
            if let unlocksItself, clock >= unlocksItself { locked = false }
            return clock < endsAt
        }
        func clearField() { log.append("clear") }
        func type(_ text: String) -> Bool {
            log.append(text == password ? "right" : "wrong")
            return true
        }
        func pressReturn() {
            log.append("return")
            if log.contains("right"), inputArrived { opensAt = clock + 1.5 }
        }
    }

    func testWakesClearsTypesAndWaits() {
        let screen = Screen()
        screen.asleep = true
        screen.wakesAfter = 0.8
        XCTAssertEqual(RemoteUnlock.run(password: "open sesame", screen: screen), .done)
        XCTAssertEqual(screen.log, ["wake", "clear", "right", "return"])
        XCTAssertGreaterThan(screen.clock, 2)
    }

    func testAWrongPasswordIsTriedOnceAndSaysSo() {
        let screen = Screen()
        let outcome = RemoteUnlock.run(password: "Swordfish9", screen: screen)
        XCTAssertEqual(outcome, .failed(RemoteUnlock.wrong))
        XCTAssertEqual(screen.log.filter { $0 == "return" }.count, 1)
        XCTAssertFalse(outcome.message!.contains("Swordfish9"))
        XCTAssertEqual(screen.clock, 6.65, accuracy: 0.2)
    }

    func testInputMacOSKeepsOutPointsToScreenSharing() {
        let screen = Screen()
        screen.inputArrived = false
        XCTAssertEqual(RemoteUnlock.run(password: "open sesame", screen: screen), .failed(RemoteUnlock.refused))
    }

    func testNeverTypesAPasswordIntoAnUnlockedMac() {
        let screen = Screen()
        screen.unlocksItself = 0.5
        XCTAssertEqual(RemoteUnlock.run(password: "open sesame", screen: screen), .done)
        XCTAssertFalse(screen.log.contains("right"))
        let open = Screen()
        open.locked = false
        XCTAssertEqual(RemoteUnlock.run(password: "open sesame", screen: open), .done)
        XCTAssertEqual(open.log, ["wake"])
    }

    func testStopsWithTheSession() {
        let screen = Screen()
        screen.endsAt = 0.3
        XCTAssertEqual(RemoteUnlock.run(password: "open sesame", screen: screen), .failed(RemoteUnlock.ended))
        XCTAssertFalse(screen.log.contains("right"))
    }
}
