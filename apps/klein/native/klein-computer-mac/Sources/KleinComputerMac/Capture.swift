// One window's pixels through ScreenCaptureKit: SCContentFilter(desktopIndependentWindow:)
// captures that window alone, even behind other windows, so nothing the user
// has on screen around or over it ever reaches the agent.

import CoreGraphics
import Foundation
import ImageIO
import KleinComputerCore
import ScreenCaptureKit

final class Box<T>: @unchecked Sendable {
    var value: T?
}

/// Runs async work from the helper's plain worker thread and waits for it.
func blocking<T>(timeout: TimeInterval, _ what: String, _ body: @escaping () async throws -> T) throws -> T {
    let box = Box<Result<T, Error>>()
    let done = DispatchSemaphore(value: 0)
    Task.detached {
        do { box.value = .success(try await body()) } catch { box.value = .failure(error) }
        done.signal()
    }
    if done.wait(timeout: .now() + timeout) == .timedOut {
        throw HelperError(.timeout, "\(what) took longer than \(Int(timeout)) seconds")
    }
    guard let result = box.value else { throw HelperError(.failed, "\(what) did not finish") }
    return try result.get()
}

enum Capture {
    /// The window at `width` x `height` pixels. ScreenCaptureKit captures it
    /// at its own backing size (points times the display's scale, 2x on
    /// Retina), and Klein scales that down itself. Asking ScreenCaptureKit for
    /// a smaller size directly depends on scalesToFit, whose default for
    /// window capture is undocumented: without it the image is cropped to the
    /// window's top-left part, and every point the agent derived from it
    /// would be off.
    static func window(_ id: CGWindowID, width: Int, height: Int) throws -> CGImage {
        let native = try nativeWindow(id)
        return try scaled(native, width: width, height: height)
    }

    /// The window at its backing size.
    static func nativeWindow(_ id: CGWindowID) throws -> CGImage {
        try blocking(timeout: 10, "the screenshot") {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            guard let window = content.windows.first(where: { $0.windowID == id }) else {
                throw HelperError(.noSuchWindow, "ScreenCaptureKit cannot see that window (it may be closed, or on a display that is off)")
            }
            let filter = SCContentFilter(desktopIndependentWindow: window)
            let scale = CGFloat(filter.pointPixelScale)
            let configuration = SCStreamConfiguration()
            configuration.width = max(1, Int((filter.contentRect.width * scale).rounded()))
            configuration.height = max(1, Int((filter.contentRect.height * scale).rounded()))
            // Already the window's own size; should it change meanwhile, scale rather than crop.
            configuration.scalesToFit = true
            configuration.preservesAspectRatio = true
            configuration.showsCursor = false
            configuration.ignoreShadowsSingleWindow = true
            return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        }
    }

    /// `image` drawn into `width` x `height` pixels.
    static func scaled(_ image: CGImage, width: Int, height: Int) throws -> CGImage {
        if image.width == width, image.height == height { return image }
        let space = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let context = CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space,
            bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
        ) else {
            throw HelperError(.failed, "could not scale the screenshot")
        }
        context.interpolationQuality = .high
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let result = context.makeImage() else { throw HelperError(.failed, "could not scale the screenshot") }
        return result
    }

    static func jpeg(_ image: CGImage, quality: Double = 0.75) throws -> Data {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data as CFMutableData, "public.jpeg" as CFString, 1, nil) else {
            throw HelperError(.failed, "could not encode the screenshot")
        }
        let options = [kCGImageDestinationLossyCompressionQuality as String: quality] as CFDictionary
        CGImageDestinationAddImage(destination, image, options)
        guard CGImageDestinationFinalize(destination) else { throw HelperError(.failed, "could not encode the screenshot") }
        return data as Data
    }

    /// A hash of a small grey thumbnail: equal before and after when nothing visible changed.
    static func fingerprint(_ image: CGImage) -> UInt64? {
        let width = 128
        let height = 80
        var pixels = [UInt8](repeating: 0, count: width * height)
        let drawn: Bool = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(
                data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
                space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue
            ) else { return false }
            context.interpolationQuality = .high
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard drawn else { return nil }
        var hash: UInt64 = 0xcbf2_9ce4_8422_2325
        for byte in pixels {
            hash ^= UInt64(byte)
            hash = hash &* 0x0000_0100_0000_01B3
        }
        return hash
    }
}
