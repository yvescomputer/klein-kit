import Foundation
import XCTest
@testable import KleinComputerCore

final class KeysTests: XCTestCase {
    let us = KeyLayout.usANSI

    /// French AZERTY: the keys at the ANSI A, Q, Z and W positions type Q, A, W and Z, and digits need shift.
    let azerty = KeyLayout(translations: [
        (keyCode: 0x00, plain: "q", shifted: "Q"), (keyCode: 0x0C, plain: "a", shifted: "A"),
        (keyCode: 0x06, plain: "w", shifted: "W"), (keyCode: 0x0D, plain: "z", shifted: "Z"),
        (keyCode: 0x08, plain: "c", shifted: "C"), (keyCode: 0x12, plain: "&", shifted: "1"),
        (keyCode: 0x2C, plain: "=", shifted: "+"), (keyCode: 0x53, plain: "1", shifted: "1"),
        (keyCode: 0x4E, plain: "-", shifted: "-"), (keyCode: 0x18, plain: "-", shifted: "_"),
        (keyCode: 0x24, plain: "\r", shifted: "\r"), (keyCode: 0x31, plain: " ", shifted: " "),
    ])

    func testParsesCombosLikeTheLinuxBackend() throws {
        XCTAssertEqual(try Keys.parse("ctrl+l", layout: us), KeyCombo(keyCode: 0x25, modifiers: .control, name: "l", character: "l"))
        XCTAssertEqual(try Keys.parse("Return", layout: us), KeyCombo(keyCode: 0x24, modifiers: [], name: "return"))
        XCTAssertEqual(try Keys.parse("cmd+shift+t", layout: us), KeyCombo(keyCode: 0x11, modifiers: [.command, .shift], name: "t", character: "t"))
        XCTAssertEqual(try Keys.parse("alt+Tab", layout: us).modifiers, .option)
        XCTAssertEqual(try Keys.parse("super+space", layout: us), KeyCombo(keyCode: 0x31, modifiers: .command, name: "space"))
        XCTAssertEqual(try Keys.parse("Page_Down", layout: us).keyCode, 0x79)
        XCTAssertEqual(try Keys.parse("BackSpace", layout: us).keyCode, 0x33)
        XCTAssertEqual(try Keys.parse("Delete", layout: us).keyCode, 0x75)
        XCTAssertEqual(try Keys.parse("esc", layout: us).keyCode, 0x35)
        XCTAssertEqual(try Keys.parse("F12", layout: us).keyCode, 0x6F)
        XCTAssertEqual(try Keys.parse(" ctrl + c ", layout: us).keyCode, 0x08)
        XCTAssertEqual(try Keys.parse("ctrl+minus", layout: us).keyCode, 0x1B)
    }

    func testPlusAndUpperCaseLettersAddShift() throws {
        XCTAssertEqual(try Keys.parse("ctrl++", layout: us), KeyCombo(keyCode: 0x18, modifiers: [.control, .shift], name: "+", character: "+"))
        XCTAssertEqual(try Keys.parse("+", layout: us).modifiers, .shift)
        XCTAssertEqual(try Keys.parse("A", layout: us).modifiers, .shift)
        XCTAssertEqual(try Keys.parse("a", layout: us).modifiers, [])
    }

    func testLooksCharactersUpInTheUsersLayout() throws {
        // Cmd+A stays select-all on AZERTY instead of becoming Cmd+Q, and Cmd+Z stays undo instead of Cmd+W.
        XCTAssertEqual(try Keys.parse("cmd+a", layout: azerty).keyCode, 0x0C)
        XCTAssertEqual(try Keys.parse("cmd+z", layout: azerty).keyCode, 0x0D)
        XCTAssertEqual(try Keys.parse("cmd+q", layout: azerty).keyCode, 0x00)
        XCTAssertEqual(try Keys.parse("ctrl++", layout: azerty), KeyCombo(keyCode: 0x2C, modifiers: [.control, .shift], name: "+", character: "+"))
        // An unshifted key wins over a shifted one, then the main block over the keypad.
        XCTAssertEqual(try Keys.parse("1", layout: azerty), KeyCombo(keyCode: 0x53, modifiers: [], name: "1", character: "1"))
        XCTAssertEqual(try Keys.parse("minus", layout: azerty).keyCode, 0x18)
        // Fixed keys are never taken from the layout table.
        XCTAssertNil(azerty.stroke(for: " "))
        XCTAssertEqual(try Keys.parse("Return", layout: azerty).keyCode, 0x24)
    }

    func testCommandChordsUseTheASCIICapableLayout() throws {
        let russian = KeyLayout(translations: [(keyCode: 0x00, plain: "ф", shifted: "Ф"), (keyCode: 0x08, plain: "с", shifted: "С")])
        XCTAssertEqual(try Keys.parse("cmd+a", layout: russian, shortcutLayout: us).keyCode, 0x00)
        XCTAssertEqual(try Keys.parse("ф", layout: russian, shortcutLayout: us).keyCode, 0x00)
        // Without Command, Latin letters must come from the layout itself.
        XCTAssertThrowsError(try Keys.parse("a", layout: russian, shortcutLayout: us))
    }

    func testRejectsUnknownKeysModifiersAndCharactersTheLayoutLacks() {
        for combo in ["", "hyper+a", "ctrl+", "ctrl+nosuchkey", "é", String(repeating: "a+", count: 40) + "a"] {
            XCTAssertThrowsError(try Keys.parse(combo, layout: us), combo)
        }
    }

    func testEveryFixedCodeIsAValidVirtualKey() {
        XCTAssertEqual(Set(Keys.fixedCodes.values).count, Keys.fixedCodes.count, "two names share a key code")
        XCTAssertTrue(Keys.fixedCodes.values.allSatisfy { $0 < 0x80 })
        XCTAssertTrue(Set(Keys.fixedCodes.values).isDisjoint(with: Set(KeyLayout.usANSI.strokes.values.map(\.keyCode))))
    }

    func testClipboardChords() throws {
        XCTAssertTrue(try Keys.parse("cmd+c", layout: us).isClipboardChord)
        XCTAssertTrue(try Keys.parse("cmd+shift+V", layout: us).isClipboardChord)
        XCTAssertFalse(try Keys.parse("ctrl+c", layout: us).isClipboardChord)
        XCTAssertFalse(try Keys.parse("cmd+z", layout: us).isClipboardChord)
        XCTAssertTrue(try Keys.parse("cmd+c", layout: azerty).isClipboardChord)
    }

    func testChunksTextWithoutSplittingCharacters() {
        XCTAssertEqual(Keys.unicodeChunks(""), [])
        XCTAssertEqual(Keys.unicodeChunks("abc", maxUnits: 2), [Array("ab".utf16), Array("c".utf16)])
        let emoji = "😀😀😀" // two UTF-16 units each
        XCTAssertEqual(Keys.unicodeChunks(emoji, maxUnits: 3).map(\.count), [2, 2, 2])
        XCTAssertEqual(Keys.unicodeChunks("héllo ✓ wörld").flatMap { $0 }, Array("héllo ✓ wörld".utf16))
    }
}

final class PolicyTests: XCTestCase {
    func testBlocksKleinAgentAppsPasswordManagersAndPrompts() {
        let blocked: [(AppIdentity, String)] = [
            (AppIdentity(bundleId: "com.yvescomputer.klein", name: "Klein"), "klein"),
            (AppIdentity(bundleId: "com.yvescomputer.klein.helper.Renderer", name: "Klein Helper (Renderer)"), "klein"),
            (AppIdentity(bundleId: nil, name: nil, executable: "klein-computer-mac"), "klein"),
            (AppIdentity(bundleId: "com.openai.chat", name: "ChatGPT"), "agent-app"),
            (AppIdentity(bundleId: "com.anthropic.claudefordesktop", name: "Claude"), "agent-app"),
            (AppIdentity(bundleId: "com.1password.1password", name: "1Password"), "password-manager"),
            (AppIdentity(bundleId: "com.apple.keychainaccess", name: "Keychain Access"), "password-manager"),
            (AppIdentity(bundleId: "com.apple.Passwords", name: "Passwords"), "password-manager"),
            (AppIdentity(bundleId: "com.apple.SecurityAgent", name: "SecurityAgent"), "auth-prompt"),
            (AppIdentity(bundleId: nil, name: "coreautha"), "auth-prompt"),
            (AppIdentity(bundleId: "com.apple.accessibility.universalAccessAuthWarn", name: nil), "auth-prompt"),
            (AppIdentity(bundleId: "com.apple.loginwindow", name: "loginwindow"), "lock-screen"),
            (AppIdentity(bundleId: "com.apple.dock", name: "Dock"), "launcher"),
        ]
        for (app, reason) in blocked {
            XCTAssertEqual(Policy.hardBlock(app), reason, "\(app)")
        }
    }

    func testBlocksKleinsOwnProcessesWhateverTheyAreCalled() {
        // A development build: `electron .` shows up as Electron.
        let dev = AppIdentity(bundleId: "com.github.Electron", name: "Electron")
        XCTAssertNil(Policy.hardBlock(dev, pid: 500))
        XCTAssertEqual(Policy.hardBlock(dev, pid: 500, kleinPids: [500, 501]), "klein")
        XCTAssertNil(Policy.hardBlock(dev, pid: 502, kleinPids: [500, 501]))
    }

    func testLeavesOrdinaryAppsAlone() {
        for app in [
            AppIdentity(bundleId: "com.apple.TextEdit", name: "TextEdit"),
            AppIdentity(bundleId: "com.apple.Safari", name: "Safari"),
            AppIdentity(bundleId: "com.yvescomputer.kleinish", name: "Kleinish"),
            AppIdentity(bundleId: "com.openaix.app", name: "Other"),
            AppIdentity(bundleId: nil, name: nil),
        ] {
            XCTAssertNil(Policy.hardBlock(app), "\(app)")
        }
    }

    func testClassifiesWarnGatedApps() {
        XCTAssertEqual(Policy.appClass(AppIdentity(bundleId: "com.apple.Terminal", name: "Terminal")), "terminal")
        XCTAssertEqual(Policy.appClass(AppIdentity(bundleId: "com.googlecode.iterm2", name: "iTerm")), "terminal")
        XCTAssertEqual(Policy.appClass(AppIdentity(bundleId: "com.apple.finder", name: "Finder")), "file-manager")
        XCTAssertEqual(Policy.appClass(AppIdentity(bundleId: "com.apple.systempreferences", name: nil)), "system-settings")
        XCTAssertNil(Policy.appClass(AppIdentity(bundleId: "com.apple.TextEdit", name: "TextEdit")))
    }

    /// The same cases packages/computer/test/unit/macos-policy.test.ts runs through Klein's TypeScript policy.
    func testDecidesTheSharedCasesLikeKleinsTypeScriptSide() throws {
        let file = repositoryRoot().appendingPathComponent("packages/computer/test/fixtures/macos-policy-cases.json")
        let cases = try XCTUnwrap(try JSON.parse(String(contentsOf: file, encoding: .utf8))["cases"]?.array)
        XCTAssertGreaterThan(cases.count, 20)
        for entry in cases {
            let app = AppIdentity(
                bundleId: entry["app"]?["bundleId"]?.string, name: entry["app"]?["name"]?.string,
                executable: entry["app"]?["executable"]?.string
            )
            let pid = entry["pid"]?.int.map { Int32($0) }
            let kleinPids = Set((entry["kleinPids"]?.array ?? []).compactMap { $0.int.map { Int32($0) } })
            XCTAssertEqual(Policy.hardBlock(app, pid: pid, kleinPids: kleinPids), entry["block"]?.string, "\(app)")
            XCTAssertEqual(Policy.appClass(app), entry["class"]?.string, "\(app)")
        }
    }

    func repositoryRoot() -> URL {
        var url = URL(fileURLWithPath: #filePath)
        for _ in 0..<7 { url.deleteLastPathComponent() }
        return url
    }

    /// The compiled tables are generated from the JSON Klein's TypeScript side reads; they must agree.
    func testMatchesTheSharedPolicyFile() throws {
        let file = repositoryRoot().appendingPathComponent("packages/computer/assets/macos-policy.json")
        let policy = try JSON.parse(String(contentsOf: file, encoding: .utf8))
        let blocks = try XCTUnwrap(policy["hardBlocks"]?.array)
        XCTAssertEqual(blocks.count, Policy.hardBlocks.count)
        for (json, rule) in zip(blocks, Policy.hardBlocks) {
            XCTAssertEqual(json["reason"]?.string, rule.reason)
            XCTAssertEqual(json["bundleIds"]?.array?.compactMap(\.string), rule.bundleIds)
            XCTAssertEqual(json["bundlePrefixes"]?.array?.compactMap(\.string), rule.bundlePrefixes)
            XCTAssertEqual(json["processNames"]?.array?.compactMap(\.string), rule.processNames)
        }
        let classes = try XCTUnwrap(policy["classes"]?.object)
        XCTAssertEqual(Set(classes.keys), Set(Policy.classes.map(\.appClass)))
        for rule in Policy.classes {
            XCTAssertEqual(classes[rule.appClass]?["bundleIds"]?.array?.compactMap(\.string), rule.bundleIds)
            XCTAssertEqual(classes[rule.appClass]?["bundlePrefixes"]?.array?.compactMap(\.string), rule.bundlePrefixes)
        }
    }
}

final class GeometryTests: XCTestCase {
    func testScalesLargeWindowsToFit() {
        let shot = ShotGeometry(frame: Rect(x: 100, y: 50, width: 2560, height: 1440))
        XCTAssertEqual(shot.pixelWidth, 1280)
        XCTAssertEqual(shot.pixelHeight, 720)
        XCTAssertEqual(shot.scale, 0.5)
        let tall = ShotGeometry(frame: Rect(x: 0, y: 0, width: 600, height: 1600))
        XCTAssertEqual(tall.pixelHeight, 800)
        XCTAssertEqual(tall.pixelWidth, 300)
    }

    func testKeepsSmallWindowsAtOnePixelPerPoint() {
        let shot = ShotGeometry(frame: Rect(x: -1200, y: 30, width: 800, height: 600))
        XCTAssertEqual(shot.scale, 1)
        XCTAssertEqual(shot.pixelWidth, 800)
        let point = try? shot.screenPoint(x: 10, y: 20)
        XCTAssertEqual(point?.x, -1189.5)
        XCTAssertEqual(point?.y, 50.5)
    }

    func testMapsScreenshotPixelsToGlobalPoints() throws {
        let shot = ShotGeometry(frame: Rect(x: 100, y: 50, width: 2560, height: 1440))
        let point = try shot.screenPoint(x: 640, y: 360)
        XCTAssertEqual(point.x, 100 + 640.5 * 2)
        XCTAssertEqual(point.y, 50 + 360.5 * 2)
        XCTAssertEqual(shot.shotRect(Rect(x: 100, y: 50, width: 200, height: 100)), Rect(x: 0, y: 0, width: 100, height: 50))
    }

    func testRefusesPointsOutsideTheScreenshot() {
        let shot = ShotGeometry(frame: Rect(x: 0, y: 0, width: 800, height: 600))
        for (x, y) in [(-1.0, 0.0), (800, 0), (0, 600), (Double.nan, 1)] {
            XCTAssertThrowsError(try shot.screenPoint(x: x, y: y))
        }
    }
}
