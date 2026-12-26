// Key names to macOS virtual key codes and modifier masks (CGEventFlags), so
// press_key takes the same combos on macOS as on Linux: "ctrl+l", "Return",
// "cmd+shift+t".
//
// Virtual key codes name physical key positions, not characters. Only keys
// that mean the same on every layout (Return, Tab, the arrows, F-keys...)
// have fixed codes here. Letters, digits and punctuation are looked up in a
// KeyLayout the macOS shell builds from the user's current keyboard layout
// (UCKeyTranslate over every key code), so "cmd+z" is Cmd+Z on AZERTY too,
// not Cmd+W.

import Foundation

public struct Modifiers: OptionSet, Hashable {
    public let rawValue: UInt64
    public init(rawValue: UInt64) { self.rawValue = rawValue }

    // CGEventFlags raw values.
    public static let shift = Modifiers(rawValue: 0x0002_0000)
    public static let control = Modifiers(rawValue: 0x0004_0000)
    public static let option = Modifiers(rawValue: 0x0008_0000)
    public static let command = Modifiers(rawValue: 0x0010_0000)
    public static let function = Modifiers(rawValue: 0x0080_0000)
}

public struct KeyCombo: Equatable {
    public let keyCode: UInt16
    public let modifiers: Modifiers
    /// The key's canonical name: "return", "f5", or the character it types ("a", "-").
    public let name: String
    /// The character, for keys that type one.
    public let character: Character?

    public init(keyCode: UInt16, modifiers: Modifiers, name: String, character: Character? = nil) {
        self.keyCode = keyCode
        self.modifiers = modifiers
        self.name = name
        self.character = character
    }

    /// Copy, cut or paste: they read or overwrite the clipboard, which macOS
    /// shares between every app in the login session. Allowed since protocol 2.
    public var isClipboardChord: Bool {
        guard modifiers.contains(.command), let character else { return false }
        return ["c", "x", "v"].contains(Character(character.lowercased()))
    }
}

/// One key press that types a character: a key code, with or without shift.
public struct KeyStroke: Equatable, Hashable {
    public let keyCode: UInt16
    public let shift: Bool

    public init(keyCode: UInt16, shift: Bool) {
        self.keyCode = keyCode
        self.shift = shift
    }
}

/// Which key types each character on one keyboard layout.
public struct KeyLayout: Equatable {
    public let strokes: [Character: KeyStroke]

    public init(strokes: [Character: KeyStroke]) { self.strokes = strokes }

    /// Builds the table from what each key code types without and with shift
    /// (UCKeyTranslate's output). When several keys type a character, the
    /// unshifted one wins, then a main-block key over a keypad key, then the
    /// lower code.
    public init(translations: [(keyCode: UInt16, plain: String?, shifted: String?)]) {
        var best: [Character: KeyStroke] = [:]
        func rank(_ stroke: KeyStroke) -> (Int, Int, Int) {
            (stroke.shift ? 1 : 0, Keys.keypadCodes.contains(stroke.keyCode) ? 1 : 0, Int(stroke.keyCode))
        }
        for (keyCode, plain, shifted) in translations {
            // Fixed keys (Return, Tab, Space, keypad Enter...) are never looked up by character.
            if Keys.fixedCodes.values.contains(keyCode) { continue }
            for (text, shift) in [(plain, false), (shifted, true)] {
                guard let text, text.count == 1, let character = text.first else { continue }
                guard character.unicodeScalars.allSatisfy({ !$0.properties.isWhitespace && $0.value >= 0x20 && $0.value != 0x7F }) else {
                    continue
                }
                let stroke = KeyStroke(keyCode: keyCode, shift: shift)
                if let current = best[character], rank(current) <= rank(stroke) { continue }
                best[character] = stroke
            }
        }
        strokes = best
    }

    public func stroke(for character: Character) -> KeyStroke? { strokes[character] }

    /// The US ANSI layout. The shell never assumes it; tests and the docs use it.
    public static let usANSI: KeyLayout = {
        let rows: [(UInt16, String, String)] = [
            (0x00, "a", "A"), (0x01, "s", "S"), (0x02, "d", "D"), (0x03, "f", "F"), (0x04, "h", "H"), (0x05, "g", "G"),
            (0x06, "z", "Z"), (0x07, "x", "X"), (0x08, "c", "C"), (0x09, "v", "V"), (0x0B, "b", "B"), (0x0C, "q", "Q"),
            (0x0D, "w", "W"), (0x0E, "e", "E"), (0x0F, "r", "R"), (0x10, "y", "Y"), (0x11, "t", "T"), (0x12, "1", "!"),
            (0x13, "2", "@"), (0x14, "3", "#"), (0x15, "4", "$"), (0x16, "6", "^"), (0x17, "5", "%"), (0x18, "=", "+"),
            (0x19, "9", "("), (0x1A, "7", "&"), (0x1B, "-", "_"), (0x1C, "8", "*"), (0x1D, "0", ")"), (0x1E, "]", "}"),
            (0x1F, "o", "O"), (0x20, "u", "U"), (0x21, "[", "{"), (0x22, "i", "I"), (0x23, "p", "P"), (0x25, "l", "L"),
            (0x26, "j", "J"), (0x27, "'", "\""), (0x28, "k", "K"), (0x29, ";", ":"), (0x2A, "\\", "|"), (0x2B, ",", "<"),
            (0x2C, "/", "?"), (0x2D, "n", "N"), (0x2E, "m", "M"), (0x2F, ".", ">"), (0x32, "`", "~"),
        ]
        return KeyLayout(translations: rows.map { (keyCode: $0.0, plain: $0.1, shifted: $0.2) })
    }()
}

public enum Keys {
    static let modifierNames: [String: Modifiers] = [
        "ctrl": .control, "control": .control,
        "shift": .shift,
        "alt": .option, "option": .option, "opt": .option,
        "cmd": .command, "command": .command, "super": .command, "meta": .command, "logo": .command, "win": .command,
        "fn": .function,
    ]

    /// Keys that mean the same on every layout -> virtual key code (kVK_* in Carbon's Events.h).
    public static let fixedCodes: [String: UInt16] = [
        "return": 0x24, "tab": 0x30, "space": 0x31, "backspace": 0x33, "escape": 0x35, "kp_enter": 0x4C,
        "f1": 0x7A, "f2": 0x78, "f3": 0x63, "f4": 0x76, "f5": 0x60, "f6": 0x61, "f7": 0x62, "f8": 0x64,
        "f9": 0x65, "f10": 0x6D, "f11": 0x67, "f12": 0x6F, "f13": 0x69, "f14": 0x6B, "f15": 0x71,
        "f16": 0x6A, "f17": 0x40, "f18": 0x4F, "f19": 0x50, "f20": 0x5A,
        "help": 0x72, "home": 0x73, "pageup": 0x74, "delete": 0x75, "end": 0x77, "pagedown": 0x79,
        "left": 0x7B, "right": 0x7C, "down": 0x7D, "up": 0x7E,
    ]

    /// The numeric keypad's codes (other than Enter), which type the same digits as the main block.
    static let keypadCodes: Set<UInt16> = [
        0x41, 0x43, 0x45, 0x47, 0x4B, 0x4E, 0x51, 0x52, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5B, 0x5C,
    ]

    /// Friendly and XKB names (what the Linux backend accepts) -> canonical fixed names.
    static let aliases: [String: String] = [
        "enter": "return", "ret": "return", "esc": "escape",
        "back_space": "backspace", "bksp": "backspace", "del": "delete", "forwarddelete": "delete",
        "page_up": "pageup", "prior": "pageup", "pgup": "pageup",
        "page_down": "pagedown", "next": "pagedown", "pgdn": "pagedown",
        "arrowup": "up", "arrowdown": "down", "arrowleft": "left", "arrowright": "right",
        "kp_return": "kp_enter",
    ]

    /// XKB names of printable keys -> the character they type.
    static let characterNames: [String: Character] = [
        "minus": "-", "equal": "=", "plus": "+", "slash": "/", "backslash": "\\", "comma": ",", "period": ".",
        "semicolon": ";", "apostrophe": "'", "quote": "'", "grave": "`", "bracketleft": "[", "bracketright": "]",
    ]

    /// Parses one chord such as "ctrl+l", "cmd+shift+t", "Return" or "ctrl++".
    ///
    /// Characters are looked up in `layout`. Chords with Command use
    /// `shortcutLayout` when there is one: the ASCII-capable layout, which is
    /// how AppKit matches key equivalents on Russian or Greek layouts.
    public static func parse(_ combo: String, layout: KeyLayout, shortcutLayout: KeyLayout? = nil) throws -> KeyCombo {
        let trimmed = combo.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty, trimmed.count <= 64 else { throw HelperError.invalid("empty or overlong key combo") }
        var parts = trimmed.split(separator: "+", omittingEmptySubsequences: false).map {
            String($0).trimmingCharacters(in: .whitespaces)
        }
        // "ctrl++" is ctrl and the plus key.
        var plus = false
        if trimmed.hasSuffix("++") {
            parts.removeLast(2)
            plus = true
        } else if trimmed == "+" {
            parts = []
            plus = true
        }
        let keyName: String
        if plus {
            keyName = "+"
        } else {
            guard let last = parts.popLast(), !last.isEmpty else {
                throw HelperError.invalid("key combo \(quoted(combo)) has no key")
            }
            keyName = last
        }
        var modifiers: Modifiers = []
        for part in parts {
            guard let modifier = modifierNames[part.lowercased()] else {
                throw HelperError.invalid("unknown modifier \(quoted(part)) in \(quoted(combo))")
            }
            modifiers.insert(modifier)
        }
        let lowered = keyName.lowercased()
        let fixed = aliases[lowered] ?? lowered
        if keyName.count > 1, let code = fixedCodes[fixed] {
            return KeyCombo(keyCode: code, modifiers: modifiers, name: fixed)
        }
        let character: Character
        if keyName.count == 1, let only = keyName.first {
            character = only
        } else if let named = characterNames[lowered] {
            character = named
        } else {
            throw HelperError.invalid("unknown key \(quoted(keyName)); use a key name like Return, Tab, Escape, Up or a single character")
        }
        let table = modifiers.contains(.command) ? (shortcutLayout ?? layout) : layout
        guard let stroke = table.stroke(for: character) else {
            throw HelperError.invalid(
                "the current keyboard layout has no key that types \(quoted(String(character))). Use type_text to enter text."
            )
        }
        if stroke.shift { modifiers.insert(.shift) }
        return KeyCombo(keyCode: stroke.keyCode, modifiers: modifiers, name: String(character).lowercased(), character: character)
    }

    /// Modifiers alone, as click and drag take them: "cmd", "cmd+shift", "alt". Empty text is none.
    public static func modifiers(_ text: String) throws -> Modifiers {
        var modifiers: Modifiers = []
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        guard trimmed.count <= 64 else { throw HelperError.invalid("modifiers is too long") }
        if trimmed.isEmpty { return modifiers }
        for part in trimmed.split(separator: "+", omittingEmptySubsequences: false) {
            let name = part.trimmingCharacters(in: .whitespaces).lowercased()
            guard let modifier = modifierNames[name] else {
                throw HelperError.invalid("unknown modifier \(quoted(name)) in \(quoted(text)); use cmd, shift, alt, ctrl or fn joined with +")
            }
            modifiers.insert(modifier)
        }
        return modifiers
    }

    static func quoted(_ text: String) -> String { "\"\(text)\"" }

    /// Splits text into chunks of at most `maxUnits` UTF-16 code units for
    /// CGEventKeyboardSetUnicodeString, never splitting a character.
    public static func unicodeChunks(_ text: String, maxUnits: Int = 20) -> [[UInt16]] {
        var chunks: [[UInt16]] = []
        var current: [UInt16] = []
        for character in text {
            let units = Array(String(character).utf16)
            if !current.isEmpty, current.count + units.count > maxUnits {
                chunks.append(current)
                current = []
            }
            current.append(contentsOf: units)
        }
        if !current.isEmpty { chunks.append(current) }
        return chunks
    }
}
