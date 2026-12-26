// The live picture of one display, through ScreenCaptureKit, which only
// speaks up when something on it changed.

import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit

struct CaptureTarget: Equatable {
    let display: CGDirectDisplayID
    let width: Int
    let height: Int
    let fps: Int
}

enum CaptureEnd {
    /// The person at the Mac pressed Stop in the menu bar.
    case stopped
    case notAllowed
    case failed
}

/// Where pictures come from; tests draw their own.
protocol FrameSource: AnyObject {
    /// A picture, its host time in seconds, and how much of it is new, 0...1. Any thread.
    var onFrame: ((CVPixelBuffer, Double, Double) -> Void)? { get set }
    /// It ended by itself; `start` tries again. Any thread.
    var onEnd: ((CaptureEnd) -> Void)? { get set }
    /// Starts, or changes over from what it was showing.
    func start(_ target: CaptureTarget)
    func stop()
}

final class ScreenFrames: NSObject, FrameSource, SCStreamOutput, SCStreamDelegate {
    var onFrame: ((CVPixelBuffer, Double, Double) -> Void)?
    var onEnd: ((CaptureEnd) -> Void)?

    private let queue = DispatchQueue(label: "klein.remote.frames", qos: .userInteractive)
    private let lock = NSLock()
    /// Counts starts, so that whatever a replaced stream still says is ignored.
    private var generation = 0
    private var stream: SCStream?
    private var display: CGDirectDisplayID?

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    static func configuration(_ target: CaptureTarget) -> SCStreamConfiguration {
        let configuration = SCStreamConfiguration()
        configuration.width = target.width
        configuration.height = target.height
        configuration.scalesToFit = true
        // The size already has the display's shape, give or take the rounding to even.
        configuration.preservesAspectRatio = false
        configuration.captureResolution = .best
        configuration.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        configuration.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
        configuration.colorSpaceName = CGColorSpace.itur_709
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(target.fps))
        // One held for the next credit, one being encoded, two for the window server to draw into.
        configuration.queueDepth = 4
        configuration.showsCursor = false
        return configuration
    }

    func start(_ target: CaptureTarget) {
        let (mine, reusable) = locked { () -> (Int, SCStream?) in
            generation += 1
            return (generation, display == target.display ? stream : nil)
        }
        Task.detached { [self] in
            do {
                if let reusable {
                    try await reusable.updateConfiguration(ScreenFrames.configuration(target))
                    return
                }
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                guard let display = content.displays.first(where: { $0.displayID == target.display }) else { return ended(mine, .failed) }
                let filter = SCContentFilter(display: display, excludingWindows: [])
                if #available(macOS 14.2, *) { filter.includeMenuBar = true }
                let made = SCStream(filter: filter, configuration: ScreenFrames.configuration(target), delegate: self)
                try made.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
                let old = locked { () -> SCStream?? in
                    guard generation == mine else { return .none }
                    defer {
                        stream = made
                        self.display = target.display
                    }
                    return .some(stream)
                }
                guard let old else { return }
                try? await old?.stopCapture()
                try await made.startCapture()
                // Replaced or stopped while it was starting.
                if locked({ stream !== made }) { try? await made.stopCapture() }
            } catch {
                ended(mine, ScreenFrames.reason(error))
            }
        }
    }

    func stop() {
        let old = locked { () -> SCStream? in
            generation += 1
            defer { stream = nil }
            return stream
        }
        if let old { Task.detached { try? await old.stopCapture() } }
    }

    private func ended(_ mine: Int, _ end: CaptureEnd) {
        let current = locked { () -> Bool in
            guard generation == mine else { return false }
            generation += 1
            stream = nil
            return true
        }
        if current { onEnd?(end) }
    }

    static func reason(_ error: Error) -> CaptureEnd {
        let error = error as NSError
        guard error.domain == SCStreamErrorDomain else { return .failed }
        switch error.code {
        case SCStreamError.userStopped.rawValue: return .stopped
        case SCStreamError.userDeclined.rawValue: return .notAllowed
        default: return .failed
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        let mine = locked { self.stream === stream ? generation : -1 }
        ended(mine, ScreenFrames.reason(error))
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sample.isValid, locked({ self.stream === stream }) else { return }
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]]
        // Anything but complete (idle, blank, suspended) has no new picture.
        guard let status = attachments?.first?[.status] as? Int, status == SCFrameStatus.complete.rawValue,
              let picture = sample.imageBuffer
        else { return }
        let size = Double(CVPixelBufferGetWidth(picture) * CVPixelBufferGetHeight(picture))
        onFrame?(picture, sample.presentationTimeStamp.seconds, ScreenFrames.changed(attachments?.first?[.dirtyRects], of: size))
    }

    /// Overlapping rectangles count twice, which errs towards a quick frame. All of it when nothing is said.
    static func changed(_ rectangles: Any?, of size: Double) -> Double {
        guard let rectangles = rectangles as? [NSDictionary], !rectangles.isEmpty else { return 1 }
        let area = rectangles.reduce(0.0) { total, rectangle in
            total + (CGRect(dictionaryRepresentation: rectangle as CFDictionary).map { Double($0.width * $0.height) } ?? size)
        }
        return min(1, max(0.0001, area / size))
    }
}
