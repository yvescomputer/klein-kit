// Where the pointer is and what it looks like, for the viewer to draw: the
// video leaves it out so that it moves without waiting for a frame.

import AppKit
import CoreGraphics
import Foundation
import KleinComputerCore

final class PointerWatch {
    private let send: (JSON) -> Void
    private let display: () -> Rect?
    private let lock = NSLock()
    private var pointer = RemotePointer()
    private var timer: Timer?
    private var image: String?
    private var sent = Set<String>()
    private var seed: Int32?
    private var imageDue = 0.0

    init(display: @escaping () -> Rect?, send: @escaping (JSON) -> Void) {
        self.display = display
        self.send = send
    }

    /// On the main thread.
    func start() {
        let timer = Timer(timeInterval: 1.0 / 60, repeats: true) { [weak self] _ in self?.look() }
        timer.tolerance = 0.004
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    func moved(x: Double, y: Double) { locked { pointer.moved(x: x, y: y, now: hostTime()) } }

    func forget() { locked { pointer.forget() } }

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    /// The window server counts cursor changes. Private; without it the picture itself is compared, less often.
    private static let currentSeed: (@convention(c) () -> Int32)? = {
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGSCurrentCursorSeed") else { return nil }
        return unsafeBitCast(symbol, to: (@convention(c) () -> Int32).self)
    }()

    private func look() {
        let now = hostTime()
        let seed = PointerWatch.currentSeed?()
        if now >= imageDue, image == nil || seed == nil || seed != self.seed {
            self.seed = seed
            // An animated cursor changes all the time; ten a second is plenty.
            imageDue = now + 0.1
            readImage()
        }
        guard let frame = display(), let point = CGEvent(source: nil)?.location else { return }
        let message = locked { pointer.look(x: point.x, y: point.y, image: image, display: frame, now: now) }
        if let message { send(message) }
    }

    private func readImage() {
        // Deprecated without a replacement for another app's cursor; the arrow stands in once it answers nil.
        let cursor = (NSCursor.value(forKey: "currentSystemCursor") as? NSCursor) ?? NSCursor.arrow
        guard let made = PointerWatch.picture(cursor) else { return }
        image = made.id
        guard sent.insert(made.id).inserted else { return }
        send(made.message)
    }

    static func picture(_ cursor: NSCursor) -> (id: String, message: JSON)? {
        let size = cursor.image.size
        guard size.width > 0, size.height > 0, size.width <= 512, size.height <= 512 else { return nil }
        // Twice the points suits every phone.
        let width = Int((size.width * 2).rounded(.up))
        let height = Int((size.height * 2).rounded(.up))
        guard let bitmap = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
            isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        ), let context = NSGraphicsContext(bitmapImageRep: bitmap) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        context.imageInterpolation = .high
        cursor.image.draw(in: NSRect(x: 0, y: 0, width: width, height: height))
        NSGraphicsContext.restoreGraphicsState()
        guard let png = bitmap.representation(using: .png, properties: [:]) else { return nil }
        var hash: UInt64 = 0xCBF2_9CE4_8422_2325
        for byte in png { hash = (hash ^ UInt64(byte)) &* 0x100_0000_01B3 }
        for value in [cursor.hotSpot.x, cursor.hotSpot.y] { hash = (hash ^ UInt64(bitPattern: Int64(value * 16))) &* 0x100_0000_01B3 }
        let id = String(hash, radix: 16)
        return (id, RemoteMessage.cursorImage(
            id: id, png: png, width: size.width, height: size.height, hotX: cursor.hotSpot.x, hotY: cursor.hotSpot.y
        ))
    }
}

/// Seconds on the host clock that captured frames are stamped with.
func hostTime() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }
