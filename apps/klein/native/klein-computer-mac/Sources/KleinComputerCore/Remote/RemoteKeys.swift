// Which Mac key a viewer means: W3C KeyboardEvent.code names, after what the
// key types on a US keyboard, to the key that types that in the Mac's own
// layout, and text to the keys that type it.

import Foundation

public enum RemoteModifier: UInt16, CaseIterable {
    // Virtual key codes.
    case leftCommand = 0x37, rightCommand = 0x36
    case leftShift = 0x38, rightShift = 0x3C
    case leftOption = 0x3A, rightOption = 0x3D
    case leftControl = 0x3B, rightControl = 0x3E
    case function = 0x3F

    public var flag: Modifiers {
        switch self {
        case .leftCommand, .rightCommand: return .command
        case .leftShift, .rightShift: return .shift
        case .leftOption, .rightOption: return .option
        case .leftControl, .rightControl: return .control
        case .function: return .function
        }
    }

    /// The flag and which side's key it is (IOLLEvent.h's NX_DEVICE... bits), as a real keyboard reports it.
    public var flags: UInt64 {
        let side: UInt64
        switch self {
        case .leftControl: side = 0x0001
        case .leftShift: side = 0x0002
        case .rightShift: side = 0x0004
        case .leftCommand: side = 0x0008
        case .rightCommand: side = 0x0010
        case .leftOption: side = 0x0020
        case .rightOption: side = 0x0040
        case .rightControl: side = 0x2000
        case .function: side = 0
        }
        return flag.rawValue | side
    }
}

/// Keys that reach macOS as system events rather than key codes (IOKit's ev_keymap.h).
public enum RemoteMediaKey: Int {
    case volumeUp = 0, volumeDown = 1, brightnessUp = 2, brightnessDown = 3, mute = 7, eject = 14
    case playPause = 16, next = 17, previous = 18
}

public enum RemoteKey: Equatable {
    case modifier(RemoteModifier)
    case capsLock
    case media(RemoteMediaKey)
    /// The same key on every layout. `flags`: what macOS puts on that key's own events.
    case fixed(UInt16, flags: UInt64)
    /// Whichever key types this; `position` is where a US keyboard has it.
    case character(Character, position: UInt16)

    static let functionKey = Modifiers.function.rawValue
    static let keypad: UInt64 = 0x0020_0000

    static let named: [String: RemoteKey] = {
        var keys: [String: RemoteKey] = [
            "MetaLeft": .modifier(.leftCommand), "MetaRight": .modifier(.rightCommand),
            "OSLeft": .modifier(.leftCommand), "OSRight": .modifier(.rightCommand),
            "ShiftLeft": .modifier(.leftShift), "ShiftRight": .modifier(.rightShift),
            "AltLeft": .modifier(.leftOption), "AltRight": .modifier(.rightOption),
            "ControlLeft": .modifier(.leftControl), "ControlRight": .modifier(.rightControl),
            "Fn": .modifier(.function), "CapsLock": .capsLock,
            "AudioVolumeUp": .media(.volumeUp), "VolumeUp": .media(.volumeUp),
            "AudioVolumeDown": .media(.volumeDown), "VolumeDown": .media(.volumeDown),
            "AudioVolumeMute": .media(.mute), "VolumeMute": .media(.mute),
            "BrightnessUp": .media(.brightnessUp), "BrightnessDown": .media(.brightnessDown),
            "MediaPlayPause": .media(.playPause), "MediaTrackNext": .media(.next), "MediaTrackPrevious": .media(.previous),
            "Eject": .media(.eject),
        ]
        let plain: [(String, UInt16)] = [
            ("Enter", 0x24), ("Tab", 0x30), ("Space", 0x31), ("Backspace", 0x33), ("Escape", 0x35),
            // The keys ISO and Japanese keyboards add have no US counterpart: by position.
            ("IntlBackslash", 0x0A), ("IntlYen", 0x5D), ("IntlRo", 0x5E), ("Lang1", 0x68), ("KanaMode", 0x68), ("Lang2", 0x66),
        ]
        for (name, code) in plain { keys[name] = .fixed(code, flags: 0) }
        let functions: [(String, UInt16)] = [
            ("F1", 0x7A), ("F2", 0x78), ("F3", 0x63), ("F4", 0x76), ("F5", 0x60), ("F6", 0x61), ("F7", 0x62), ("F8", 0x64),
            ("F9", 0x65), ("F10", 0x6D), ("F11", 0x67), ("F12", 0x6F), ("F13", 0x69), ("F14", 0x6B), ("F15", 0x71), ("F16", 0x6A),
            ("F17", 0x40), ("F18", 0x4F), ("F19", 0x50), ("F20", 0x5A),
            ("PrintScreen", 0x69), ("ScrollLock", 0x6B), ("Pause", 0x71), ("ContextMenu", 0x6E),
            ("Help", 0x72), ("Insert", 0x72), ("Home", 0x73), ("PageUp", 0x74), ("Delete", 0x75), ("End", 0x77), ("PageDown", 0x79),
        ]
        // macOS marks these as fn keys; its own shortcuts (Mission Control, spaces) look for that.
        for (name, code) in functions { keys[name] = .fixed(code, flags: functionKey) }
        let arrows: [(String, UInt16)] = [("ArrowLeft", 0x7B), ("ArrowRight", 0x7C), ("ArrowDown", 0x7D), ("ArrowUp", 0x7E)]
        for (name, code) in arrows { keys[name] = .fixed(code, flags: functionKey | keypad) }
        let pad: [(String, UInt16)] = [
            ("Numpad0", 0x52), ("Numpad1", 0x53), ("Numpad2", 0x54), ("Numpad3", 0x55), ("Numpad4", 0x56), ("Numpad5", 0x57),
            ("Numpad6", 0x58), ("Numpad7", 0x59), ("Numpad8", 0x5B), ("Numpad9", 0x5C), ("NumpadDecimal", 0x41),
            ("NumpadMultiply", 0x43), ("NumpadAdd", 0x45), ("NumLock", 0x47), ("NumpadClear", 0x47), ("NumpadDivide", 0x4B),
            ("NumpadEnter", 0x4C), ("NumpadSubtract", 0x4E), ("NumpadEqual", 0x51), ("NumpadComma", 0x5F),
        ]
        for (name, code) in pad { keys[name] = .fixed(code, flags: keypad) }
        let characters: [(String, Character)] = [
            ("Minus", "-"), ("Equal", "="), ("BracketLeft", "["), ("BracketRight", "]"), ("Backslash", "\\"), ("Semicolon", ";"),
            ("Quote", "'"), ("Backquote", "`"), ("Comma", ","), ("Period", "."), ("Slash", "/"),
        ] + (0...9).map { ("Digit\($0)", Character("\($0)")) }
            + "abcdefghijklmnopqrstuvwxyz".map { ("Key" + $0.uppercased(), $0) }
        for (name, character) in characters {
            keys[name] = .character(character, position: KeyLayout.usANSI.stroke(for: character)!.keyCode)
        }
        return keys
    }()

    public init?(code: String) {
        guard let key = RemoteKey.named[code] else { return nil }
        self = key
    }
}

/// One press: a key with its modifiers.
public struct RemoteStroke: Equatable {
    public let keyCode: UInt16
    public let modifiers: Modifiers

    public init(keyCode: UInt16, modifiers: Modifiers = []) {
        self.keyCode = keyCode
        self.modifiers = modifiers
    }

    /// What a real press of it carries.
    var flags: UInt64 { modifiers.rawValue | (Keys.keypadCodes.contains(keyCode) ? RemoteKey.keypad : 0) }
}

/// Which keys type what in one keyboard layout.
public struct RemoteLayout: Equatable {
    /// What a key types with some modifiers held. Dead keys, which type nothing yet, are left out.
    public struct Level {
        public let modifiers: Modifiers
        public let types: [UInt16: String]

        public init(modifiers: Modifiers, types: [UInt16: String]) {
            self.modifiers = modifiers
            self.types = types
        }
    }

    private let typing: [Character: RemoteStroke]
    private let shortcuts: [Character: RemoteStroke]

    /// `levels`, the easiest first, are for typing. `shortcuts`, the best first, are what the keys mean
    /// while Command is held: Latin letters even on a Russian layout, QWERTY on "Dvorak - QWERTY ⌘".
    public init(levels: [Level], shortcuts: [Level]) {
        // Typed digits come from the row above the letters even where they need Shift (French)...
        typing = RemoteLayout.table(levels, keypad: false).merging(RemoteLayout.table(levels, keypad: true)) { row, _ in row }
        // ...but Command-1 may not turn into Command-Shift-1 there, and the keypad has a plain 1.
        self.shortcuts = RemoteLayout.table(shortcuts, keypad: true)
    }

    private static func table(_ levels: [Level], keypad: Bool) -> [Character: RemoteStroke] {
        var best: [Character: RemoteStroke] = [:]
        let fixed: Set<UInt16> = [0x24, 0x30, 0x33, 0x35, 0x4C]
        for level in levels {
            // A main-block key before the keypad's, then the lower code.
            let codes = level.types.keys.sorted { (Keys.keypadCodes.contains($0) ? 1 : 0, $0) < (Keys.keypadCodes.contains($1) ? 1 : 0, $1) }
            for code in codes where !fixed.contains(code) && (keypad || !Keys.keypadCodes.contains(code)) {
                guard let text = level.types[code], text.count == 1, let character = text.first, best[character] == nil,
                      character.unicodeScalars.allSatisfy({ $0.value >= 0x20 && !(0x7F...0x9F).contains($0.value) && !(0xF700...0xF8FF).contains($0.value) })
                else { continue }
                best[character] = RemoteStroke(keyCode: code, modifiers: level.modifiers)
            }
        }
        return best
    }

    public func stroke(typing character: Character) -> RemoteStroke? { typing[character] }

    /// The key for a chord or a held key: the one that types `character`, else the one in its US place.
    func stroke(for character: Character, position: UInt16, held: Modifiers) -> RemoteStroke {
        if held.contains(.command) || held.contains(.control) {
            return shortcuts[character] ?? RemoteStroke(keyCode: position)
        }
        return typing[character] ?? RemoteStroke(keyCode: position)
    }

    /// A US keyboard: for tests, and for a Mac whose layout can't be read.
    public static let us: RemoteLayout = {
        func level(_ modifiers: Modifiers, shift: Bool) -> Level {
            var types: [UInt16: String] = [0x31: " "]
            for (character, stroke) in KeyLayout.usANSI.strokes where stroke.shift == shift { types[stroke.keyCode] = String(character) }
            return Level(modifiers: modifiers, types: types)
        }
        return RemoteLayout(levels: [level([], shift: false), level(.shift, shift: true)], shortcuts: [level([], shift: false)])
    }()
}

/// One press while typing text. `text` is what it types, which the event carries too: an app that
/// reads characters gets exactly these, whatever it makes of the key.
public struct RemoteTyping: Equatable {
    public let stroke: RemoteStroke
    public let text: [UInt16]

    static let enter = RemoteTyping(stroke: RemoteStroke(keyCode: 0x24), text: [])
    static let tab = RemoteTyping(stroke: RemoteStroke(keyCode: 0x30), text: [])

    /// The presses that type `text`. Characters the layout has no key for (or only a dead key) go as
    /// Unicode alone, on key 0 without modifiers.
    public static func plan(_ text: String, layout: RemoteLayout) -> [RemoteTyping] {
        text.flatMap { character -> [RemoteTyping] in
            switch character {
            case "\n", "\r", "\r\n": return [.enter]
            case "\t": return [.tab]
            default:
                let units = Array(String(character).utf16)
                if let stroke = layout.stroke(typing: character) { return [RemoteTyping(stroke: stroke, text: units)] }
                // An event holds 20 units; only stacked emoji and accents come near.
                return stride(from: 0, to: units.count, by: 20).map {
                    RemoteTyping(stroke: RemoteStroke(keyCode: 0), text: Array(units[$0..<min($0 + 20, units.count)]))
                }
            }
        }
    }
}
