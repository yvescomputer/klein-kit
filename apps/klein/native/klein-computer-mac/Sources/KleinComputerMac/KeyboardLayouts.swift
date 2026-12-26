// The user's keyboard layouts as KeyLayout tables: which key code types each
// character, read with UCKeyTranslate over every key code, without and with
// shift. Built fresh for every press_key, so a layout switch applies at once.
// Text Input Sources must be read on the main thread.

import Carbon
import Foundation
import KleinComputerCore

enum KeyboardLayouts {
    /// The current layout, for plain keys, and the ASCII-capable one, for Command chords.
    static func current() -> (layout: KeyLayout, shortcuts: KeyLayout)? {
        onMain { () -> (layout: KeyLayout, shortcuts: KeyLayout)? in
            guard let current = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
                  let layout = table(current)
            else { return nil }
            let ascii = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue()
            return (layout, ascii.flatMap(table) ?? layout)
        }
    }

    static func table(_ source: TISInputSource) -> KeyLayout? {
        guard let pointer = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return nil }
        let data = Unmanaged<CFData>.fromOpaque(pointer).takeUnretainedValue() as Data
        let keyboardType = UInt32(LMGetKbdType())
        return data.withUnsafeBytes { raw -> KeyLayout? in
            guard let base = raw.baseAddress else { return nil }
            let layout = base.assumingMemoryBound(to: UCKeyboardLayout.self)
            var rows: [(keyCode: UInt16, plain: String?, shifted: String?)] = []
            for code in UInt16(0)..<128 {
                rows.append((
                    keyCode: code,
                    plain: translate(layout, code, modifiers: 0, keyboardType: keyboardType),
                    shifted: translate(layout, code, modifiers: UInt32(shiftKey >> 8) & 0xFF, keyboardType: keyboardType)
                ))
            }
            return KeyLayout(translations: rows)
        }
    }

    static func translate(_ layout: UnsafePointer<UCKeyboardLayout>, _ code: UInt16, modifiers: UInt32, keyboardType: UInt32) -> String? {
        var deadKeys: UInt32 = 0
        var length = 0
        var characters = [UniChar](repeating: 0, count: 8)
        let status = UCKeyTranslate(
            layout, code, UInt16(kUCKeyActionDisplay), modifiers, keyboardType,
            OptionBits(kUCKeyTranslateNoDeadKeysMask), &deadKeys, 8, &length, &characters
        )
        guard status == noErr, length > 0 else { return nil }
        return String(utf16CodeUnits: characters, count: length)
    }
}
