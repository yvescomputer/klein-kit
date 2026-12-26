// The displays a viewer can pick from.

import AppKit
import CoreGraphics
import KleinComputerCore
import KleinComputerMac

struct MacDisplay: Equatable {
    let id: CGDirectDisplayID
    let info: RemoteDisplayInfo
}

enum MacDisplays {
    /// Every display with a picture of its own, asleep ones too, the main one first.
    static func all() -> [MacDisplay] {
        var ids = [CGDirectDisplayID](repeating: 0, count: 16)
        var count: UInt32 = 0
        guard CGGetOnlineDisplayList(16, &ids, &count) == .success else { return [] }
        let names = onMain {
            NSScreen.screens.reduce(into: [CGDirectDisplayID: String]()) { names, screen in
                if let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber { names[id.uint32Value] = screen.localizedName }
            }
        }
        let main = CGMainDisplayID()
        return ids.prefix(Int(count)).filter { CGDisplayMirrorsDisplay($0) == kCGNullDirectDisplay }.compactMap { id in
            let bounds = CGDisplayBounds(id)
            guard bounds.width > 0, bounds.height > 0 else { return nil }
            // The longer sides, because a mode doesn't know the display is turned.
            let scale = CGDisplayCopyDisplayMode(id).map { Double(max($0.pixelWidth, $0.pixelHeight)) / Double(max(bounds.width, bounds.height)) } ?? 1
            let uuid = CGDisplayCreateUUIDFromDisplayID(id)?.takeRetainedValue()
            let name = names[id] ?? (CGDisplayIsBuiltin(id) != 0 ? "Built-in display" : "Display")
            return MacDisplay(id: id, info: RemoteDisplayInfo(
                id: uuid.map { CFUUIDCreateString(nil, $0) as String } ?? String(id), name: name,
                frame: Rect(x: bounds.minX, y: bounds.minY, width: bounds.width, height: bounds.height), scale: scale, primary: id == main
            ))
        }.sorted { $0.info.primary && !$1.info.primary }
    }
}
