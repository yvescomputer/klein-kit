// Windows as the window server lists them (CGWindowList). Listing needs no
// permission; titles need Screen Recording, so the AX title fills in.

import AppKit
import CoreGraphics
import Foundation
import KleinComputerCore

struct WindowInfo {
    let id: CGWindowID
    let pid: pid_t
    let ownerName: String?
    let title: String?
    /// Global points, top-left origin.
    let frame: Rect
    let layer: Int
    let onScreen: Bool
}

enum Windows {
    static func parse(_ entry: [String: Any]) -> WindowInfo? {
        guard let number = entry[kCGWindowNumber as String] as? NSNumber,
              let pid = entry[kCGWindowOwnerPID as String] as? NSNumber,
              let bounds = entry[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary)
        else { return nil }
        return WindowInfo(
            id: CGWindowID(number.uint32Value),
            pid: pid_t(pid.int32Value),
            ownerName: entry[kCGWindowOwnerName as String] as? String,
            title: entry[kCGWindowName as String] as? String,
            frame: Rect(x: Double(rect.origin.x), y: Double(rect.origin.y), width: Double(rect.width), height: Double(rect.height)),
            layer: (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0,
            onScreen: (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
        )
    }

    static func list(_ options: CGWindowListOption, _ relativeTo: CGWindowID = kCGNullWindowID) -> [WindowInfo] {
        guard let entries = CGWindowListCopyWindowInfo(options, relativeTo) as? [[String: Any]] else { return [] }
        return entries.compactMap(parse)
    }

    /// Every ordinary app window (layer 0), on any Space, minimized or not, front to back.
    static func all() -> [WindowInfo] {
        let me = getpid()
        return list([.optionAll, .excludeDesktopElements]).filter {
            $0.layer == 0 && $0.pid != me && $0.frame.width >= 40 && $0.frame.height >= 40
        }
    }

    static func onScreenIds() -> Set<CGWindowID> {
        Set(list([.optionOnScreenOnly, .excludeDesktopElements]).map(\.id))
    }

    static func info(_ id: CGWindowID) -> WindowInfo? {
        // optionIncludingWindow finds only windows on screen (macOS 27): one on
        // another Space, minimized or hidden is in the full list, as all() lists it.
        list(.optionIncludingWindow, id).first { $0.id == id }
            ?? list([.optionAll, .excludeDesktopElements]).first { $0.id == id }
    }
}
