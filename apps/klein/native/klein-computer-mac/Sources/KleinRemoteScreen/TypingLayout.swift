// The current keyboard layout as RemoteLayout tables, and stepping around an
// input method (Japanese, Chinese...) that would swallow what is typed.

import Carbon
import Foundation
import KleinComputerCore
import KleinComputerMac

final class TypingLayout {
    private var cached: (id: String, layout: RemoteLayout)?
    /// The input method to go back to.
    private var replaced: TISInputSource?

    /// The layout for keys and chords.
    func current() -> RemoteLayout { onMain { read() } }

    /// The layout for typing text now. While an input method would turn letters into something else, the
    /// plain layout it's built on takes over; macOS does the same for password fields. `restore` undoes it.
    func forText() -> RemoteLayout {
        let switched = onMain { () -> Bool in
            guard !IsSecureEventInputEnabled(), !MacState.locked, let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
                  TypingLayout.string(source, kTISPropertyInputSourceType) != kTISTypeKeyboardLayout as String,
                  let plain = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue(),
                  TISSelectInputSource(plain) == noErr
            else { return false }
            if replaced == nil { replaced = source }
            return true
        }
        // The app with the keyboard hears about it a moment later.
        if switched { usleep(80_000) }
        return current()
    }

    var needsRestore: Bool { replaced != nil }

    func restore() {
        guard let source = replaced else { return }
        replaced = nil
        onMain { _ = TISSelectInputSource(source) }
    }

    private func read() -> RemoteLayout {
        guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue() else { return .us }
        let ascii = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue()
        let id = [source, ascii].map { $0.flatMap { TypingLayout.string($0, kTISPropertyInputSourceID) } ?? "" }.joined(separator: "+")
        if let cached, cached.id == id { return cached.layout }
        guard let layout = TypingLayout.layout(source, ascii: ascii) else { return .us }
        cached = (id, layout)
        return layout
    }

    static func string(_ source: TISInputSource, _ key: CFString) -> String? {
        TISGetInputSourceProperty(source, key).map { Unmanaged<CFString>.fromOpaque($0).takeUnretainedValue() as String }
    }

    static func layout(_ source: TISInputSource, ascii: TISInputSource?) -> RemoteLayout? {
        guard let plain = level(source, []) else { return nil }
        let typing = [plain] + [Modifiers.shift, .option, [.shift, .option]].compactMap { level(source, $0) }
        var shortcuts = [level(source, [], command: true), level(source, .shift, command: true)]
        if let ascii { shortcuts += [level(ascii, []), level(ascii, .shift)] }
        return RemoteLayout(levels: typing, shortcuts: shortcuts.compactMap { $0 })
    }

    private static func level(_ source: TISInputSource, _ modifiers: Modifiers, command: Bool = false) -> RemoteLayout.Level? {
        guard let pointer = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return nil }
        let data = Unmanaged<CFData>.fromOpaque(pointer).takeUnretainedValue() as Data
        var state: UInt32 = command ? UInt32(cmdKey >> 8) : 0
        if modifiers.contains(.shift) { state |= UInt32(shiftKey >> 8) }
        if modifiers.contains(.option) { state |= UInt32(optionKey >> 8) }
        let keyboard = UInt32(LMGetKbdType())
        var types: [UInt16: String] = [:]
        data.withUnsafeBytes { raw in
            guard let layout = raw.baseAddress?.assumingMemoryBound(to: UCKeyboardLayout.self) else { return }
            for code in UInt16(0)..<128 {
                var dead: UInt32 = 0
                var length = 0
                var characters = [UniChar](repeating: 0, count: 8)
                let status = UCKeyTranslate(layout, code, UInt16(kUCKeyActionDown), state, keyboard, 0, &dead, 8, &length, &characters)
                // A dead key waits for the next one: it types nothing by itself.
                guard status == noErr, dead == 0, length > 0 else { continue }
                types[code] = String(utf16CodeUnits: characters, count: length)
            }
        }
        return RemoteLayout.Level(modifiers: modifiers, types: types)
    }
}
