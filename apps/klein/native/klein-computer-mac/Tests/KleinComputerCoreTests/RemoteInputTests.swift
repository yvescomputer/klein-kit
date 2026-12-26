import XCTest
@testable import KleinComputerCore

/// German: Z and Y swapped, @ and brackets on Option, ^ ´ ` dead.
let german: RemoteLayout = {
    var plain: [UInt16: String] = [0x31: " "], shifted: [UInt16: String] = [:]
    for (character, stroke) in KeyLayout.usANSI.strokes {
        if stroke.shift { shifted[stroke.keyCode] = String(character) } else { plain[stroke.keyCode] = String(character) }
    }
    plain[0x06] = "y"; plain[0x10] = "z"; shifted[0x06] = "Y"; shifted[0x10] = "Z"
    plain[0x21] = "ü"; plain[0x1E] = "+"; plain[0x1B] = "ß"; plain[0x2C] = "-"; plain[0x29] = "ö"; plain[0x27] = "ä"
    shifted[0x21] = "Ü"; shifted[0x1E] = "*"; shifted[0x1B] = "?"; shifted[0x2C] = "_"; shifted[0x1A] = "/"; shifted[0x13] = "\""
    plain[0x18] = nil; shifted[0x18] = nil; shifted[0x16] = "&"; plain[0x32] = "<"; shifted[0x32] = ">"; plain[0x0A] = nil; plain[0x2A] = "#"; shifted[0x2A] = "'"
    let option: [UInt16: String] = [0x25: "@", 0x17: "[", 0x16: "]", 0x0E: "€"]
    let levels = [
        RemoteLayout.Level(modifiers: [], types: plain), .init(modifiers: .shift, types: shifted), .init(modifiers: .option, types: option),
    ]
    return RemoteLayout(levels: levels, shortcuts: Array(levels.prefix(2)))
}()

final class RemoteInputTests: XCTestCase {
    var events: [RemoteEvent] = []
    var held: [RemoteHeld] = []
    var input: RemoteInput!

    override func setUp() {
        events = []
        held = []
        input = RemoteInput(post: { self.events.append($0) }, changed: { self.held.append($0) })
    }

    func press(_ code: String, _ layout: RemoteLayout = .us, now: Double = 0) { input.key(code, down: true, layout: { layout }, now: now) }
    func lift(_ code: String) { input.key(code, down: false, layout: { .us }, now: 0) }
    func type(_ text: String, _ layout: RemoteLayout = .us) { XCTAssertTrue(input.type(text, layout: layout) { true }) }

    /// The key codes pressed, with the flags they carried.
    var presses: [(UInt16, UInt64)] {
        events.compactMap { if case let .key(code, true, _, flags, _) = $0 { return (code, flags) } else { return nil } }
    }

    // MARK: keys

    func testCommandZIsUndoOnAGermanKeyboardToo() {
        press("MetaLeft")
        press("KeyZ", german)
        XCTAssertEqual(events, [
            .modifier(0x37, flags: 0x10_0008),
            .key(0x10, down: true, repeated: false, flags: 0x10_0008, text: nil),
        ])
        events = []
        lift("KeyZ")
        lift("MetaLeft")
        XCTAssertEqual(events, [.key(0x10, down: false, repeated: false, flags: 0x10_0008, text: nil), .modifier(0x37, flags: 0)])
    }

    func testAKeyComesUpWhereItWentDownWhateverTheLayoutIsByThen() {
        press("KeyZ", german)
        lift("KeyZ")
        XCTAssertEqual(events.last, .key(0x10, down: false, repeated: false, flags: 0, text: nil))
    }

    func testACharacterTheLayoutHasNoShortcutKeyForGoesByPosition() {
        press("ControlLeft")
        press("BracketLeft", german)
        XCTAssertEqual(presses.last?.0, 0x21)
        lift("ControlLeft")
        lift("BracketLeft")
        press("BracketLeft", german)
        XCTAssertEqual(presses.last?.0, 0x17)
        XCTAssertEqual(presses.last?.1, Modifiers.option.rawValue)
    }

    func testArrowsAndFunctionKeysCarryTheFlagsMacShortcutsLookFor() {
        press("ControlLeft")
        press("ArrowLeft")
        XCTAssertEqual(presses.last?.1, 0x4_0001 | 0x80_0000 | 0x20_0000)
        press("F5")
        XCTAssertEqual(presses.last?.1, 0x4_0001 | 0x80_0000)
    }

    func testBothShiftsHeldStayShiftUntilTheLastIsUp() {
        press("ShiftLeft")
        press("ShiftRight")
        lift("ShiftLeft")
        XCTAssertEqual(events.last, .modifier(0x38, flags: 0x2_0004))
        lift("ShiftRight")
        XCTAssertEqual(events.last, .modifier(0x3C, flags: 0))
    }

    func testEveryKeyOnAKeyboardHasAMeaning() {
        var codes: [String] = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".map { "Key\($0)" }
        for digit in 0...9 { codes += ["Digit\(digit)", "Numpad\(digit)"] }
        for number in 1...20 { codes.append("F\(number)") }
        codes += ["Enter", "Tab", "Space", "Escape", "Backspace", "Delete", "Home", "End", "PageUp", "PageDown"]
        codes += ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "CapsLock", "Fn", "AudioVolumeUp", "BrightnessDown", "MediaPlayPause"]
        codes += ["Minus", "Equal", "BracketLeft", "BracketRight", "Backslash", "Semicolon", "Quote", "Backquote", "Comma", "Period", "Slash"]
        for code in codes { XCTAssertNotNil(RemoteKey(code: code), code) }
        press("Nonsense")
        XCTAssertEqual(events, [])
    }

    func testCapsLockTogglesOncePerPress() {
        press("CapsLock")
        press("CapsLock")
        lift("CapsLock")
        XCTAssertEqual(events, [.capsLock])
        XCTAssertNil(input.nextRepeat)
    }

    func testMediaKeysGoDownAndUp() {
        press("AudioVolumeUp")
        lift("AudioVolumeUp")
        XCTAssertEqual(events, [.media(.volumeUp, down: true, repeated: false, flags: 0), .media(.volumeUp, down: false, repeated: false, flags: 0)])
    }

    // MARK: repeating

    func testAHeldKeyRepeatsLikeAKeyboardsDoes() {
        press("Backspace", now: 10)
        XCTAssertEqual(input.nextRepeat!, 10.4, accuracy: 1e-9)
        input.repeatKey(now: 10.3)
        XCTAssertEqual(presses.count, 1)
        input.repeatKey(now: 10.4)
        XCTAssertEqual(events.last, .key(0x33, down: true, repeated: true, flags: 0, text: nil))
        XCTAssertEqual(input.nextRepeat!, 10.435, accuracy: 1e-9)
        // Late by a second: one press, not thirty.
        input.repeatKey(now: 11.4)
        input.repeatKey(now: 11.41)
        XCTAssertEqual(presses.count, 3)
        lift("Backspace")
        XCTAssertNil(input.nextRepeat)
        input.repeatKey(now: 20)
        XCTAssertEqual(presses.count, 3)
    }

    func testModifiersDontRepeatAndOnlyTheLastKeyDoes() {
        press("ShiftLeft")
        XCTAssertNil(input.nextRepeat)
        press("KeyA", now: 1)
        press("KeyB", now: 2)
        input.repeatKey(now: 3)
        XCTAssertEqual(presses.last?.0, 0x0B)
        lift("KeyA")
        XCTAssertNotNil(input.nextRepeat)
    }

    func testReleaseStopsRepeatingAndLetsGoOfEverything() {
        input.move(x: 5, y: 6)
        press("MetaLeft")
        press("ShiftRight")
        press("KeyA")
        input.button(.left, down: true, x: 5, y: 6, clicks: 1)
        input.scroll(dx: 0, dy: 4, phase: .begin)
        XCTAssertEqual(input.held, RemoteHeld(keys: [0], modifiers: [0x37, 0x3C], buttons: [.left]))
        events = []
        input.releaseAll()
        XCTAssertEqual(events, [
            .key(0, down: false, repeated: false, flags: 0x12_000C, text: nil),
            .mouse(.up, .left, x: 5, y: 6, clicks: 1, flags: 0x12_000C),
            .modifier(0x3C, flags: 0x10_0008),
            .modifier(0x37, flags: 0),
            .scroll(dx: 0, dy: 0, phase: 4, momentum: 0, flags: 0),
        ])
        XCTAssertEqual(held.last, RemoteHeld())
        XCTAssertNil(input.nextRepeat)
        events = []
        input.releaseAll()
        lift("KeyA")
        XCTAssertEqual(events, [])
    }

    func testTheGuardHearsOfAPressBeforeItHappens() {
        var order: [String] = []
        let input = RemoteInput(post: { _ in order.append("post") }, changed: { order.append($0 == RemoteHeld() ? "free" : "held") })
        input.key("KeyA", down: true, layout: { .us }, now: 0)
        input.key("KeyA", down: false, layout: { .us }, now: 0)
        input.key("ShiftLeft", down: true, layout: { .us }, now: 0)
        input.key("ShiftLeft", down: false, layout: { .us }, now: 0)
        XCTAssertEqual(order, ["held", "post", "post", "free", "held", "post", "post", "free"])
    }

    func testTheGuardLetsGoOfWhatWasHeld() {
        let held = RemoteHeld(keys: [0x33], modifiers: [0x37], buttons: [.right], relock: true)
        let read = RemoteHeld(line: held.line)
        XCTAssertEqual(read, held)
        XCTAssertEqual(read?.releases(x: 1, y: 2), [
            .key(0x33, down: false, repeated: false, flags: 0, text: nil),
            .mouse(.up, .right, x: 1, y: 2, clicks: 1, flags: 0),
            .modifier(0x37, flags: 0),
        ])
    }

    // MARK: pointer

    func testADoubleClickAndADrag() {
        input.button(.left, down: true, x: 10, y: 10, clicks: 2)
        input.move(x: 20, y: 10)
        input.button(.left, down: false, x: 20, y: 10, clicks: 2)
        input.move(x: 30, y: 10)
        XCTAssertEqual(events, [
            .mouse(.move, .left, x: 10, y: 10, clicks: 0, flags: 0),
            .mouse(.down, .left, x: 10, y: 10, clicks: 2, flags: 0),
            .mouse(.drag, .left, x: 20, y: 10, clicks: 2, flags: 0),
            .mouse(.up, .left, x: 20, y: 10, clicks: 2, flags: 0),
            .mouse(.move, .left, x: 30, y: 10, clicks: 0, flags: 0),
        ])
    }

    func testCommandClickAndButtonsThatWereNeverDown() {
        press("MetaLeft")
        input.button(.right, down: false, x: 1, y: 1, clicks: 1)
        input.button(.right, down: true, x: 1, y: 1, clicks: 1)
        XCTAssertEqual(events.last, .mouse(.down, .right, x: 1, y: 1, clicks: 1, flags: 0x10_0008))
        XCTAssertEqual(events.count, 3)
    }

    // MARK: scrolling

    func testScrollingIsAGestureThenMomentum() {
        var scroll = RemoteScroll()
        func step(_ dy: Double, _ phase: RemoteScrollPhase?) -> [[Int]] { scroll.add(dx: 0, dy: dy, phase: phase).map { [$0.dy, $0.phase, $0.momentum] } }
        XCTAssertEqual(step(0.4, .begin), [[0, 1, 0]])
        XCTAssertEqual(step(0.4, .change), [])
        XCTAssertEqual(step(0.4, .change), [[1, 2, 0]])
        XCTAssertEqual(step(0, .end), [[0, 4, 0]])
        XCTAssertEqual(step(9.9, .momentum), [[10, 0, 1]])
        XCTAssertEqual(step(5, .momentum), [[5, 0, 2]])
        // A finger down again catches it.
        XCTAssertEqual(step(-3, .begin), [[0, 0, 3], [-3, 1, 0]])
        XCTAssertEqual(step(0, .end), [[0, 4, 0]])
        XCTAssertEqual(step(2, .momentum), [[2, 0, 1]])
        XCTAssertEqual(step(0, .momentumEnd), [[0, 0, 3]])
        XCTAssertEqual(step(0, .momentumEnd), [])
        XCTAssertEqual(step(12, nil), [[12, 0, 0]])
        // A begin that got lost.
        XCTAssertEqual(step(4, .change), [[4, 1, 0]])
    }

    // MARK: text

    func testTextUsesTheRealKeysOfTheLayout() {
        type("Az@", german)
        XCTAssertEqual(events, [
            .modifier(0x38, flags: 0x2_0002),
            .key(0x00, down: true, repeated: false, flags: 0x2_0002, text: [65]),
            .key(0x00, down: false, repeated: false, flags: 0x2_0002, text: [65]),
            .modifier(0x38, flags: 0),
            .key(0x10, down: true, repeated: false, flags: 0, text: [122]),
            .key(0x10, down: false, repeated: false, flags: 0, text: [122]),
            .modifier(0x3A, flags: 0x8_0020),
            .key(0x25, down: true, repeated: false, flags: 0x8_0020, text: [64]),
            .key(0x25, down: false, repeated: false, flags: 0x8_0020, text: [64]),
            .modifier(0x3A, flags: 0),
        ])
    }

    func testEveryPrintableCharacterArrivesOnEveryLayout() {
        let text = String((0x20..<0x7F).map { Character(Unicode.Scalar($0)) }) + "äß€é漢字🙂👩‍👩‍👧"
        for layout in [RemoteLayout.us, german] {
            events = []
            type(text, layout)
            let typed = events.flatMap { event -> [UInt16] in if case let .key(_, true, _, _, units) = event { return units ?? [] } else { return [] } }
            XCTAssertEqual(String(decoding: typed, as: UTF16.self), text)
        }
    }

    func testDeadAndMissingCharactersGoAsUnicodeAlone() {
        type("^🙂", german)
        XCTAssertEqual(events.first, .key(0, down: true, repeated: false, flags: 0, text: [94]))
        XCTAssertEqual(presses.count, 2)
        XCTAssertEqual(presses.last?.1, 0)
    }

    func testNewLinesAndTabsAreKeys() {
        type("a\r\n\tb\n")
        XCTAssertEqual(presses.map(\.0), [0x00, 0x24, 0x30, 0x0B, 0x24])
    }

    func testHeldModifiersDontChangeText() {
        press("MetaLeft")
        events = []
        type("q")
        XCTAssertEqual(presses.map(\.1), [0])
        // ...and are still held after it.
        XCTAssertEqual(input.held.modifiers, [0x37])
    }

    func testTypingStopsCleanlyWhenTold() {
        var count = 0
        XCTAssertFalse(input.type("ABC", layout: .us) { count += 1; return count < 2 })
        XCTAssertEqual(presses.count, 2)
        XCTAssertEqual(events.last, .modifier(0x38, flags: 0))
        XCTAssertEqual(input.held, RemoteHeld())
    }

    func testShortcutsUseLatinLettersOnACyrillicLayout() {
        let cyrillic = RemoteLayout.Level(modifiers: [], types: [0x08: "с", 0x00: "ф"])
        let layout = RemoteLayout(levels: [cyrillic], shortcuts: [cyrillic, .init(modifiers: [], types: [0x08: "c", 0x00: "a"])])
        press("MetaLeft")
        press("KeyC", layout)
        XCTAssertEqual(presses.last?.0, 0x08)
        events = []
        type("cф", layout)
        XCTAssertEqual(presses.map(\.0), [0, 0])
        XCTAssertEqual(events.first, .key(0, down: true, repeated: false, flags: 0, text: [99]))
    }
}
