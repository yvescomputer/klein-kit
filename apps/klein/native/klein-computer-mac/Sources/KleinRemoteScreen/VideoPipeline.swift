// From pictures to wire frames: holds the newest picture, encodes it when
// the viewer has room for a frame, and numbers what comes out.

import CoreVideo
import Foundation
import KleinComputerCore

final class VideoPipeline {
    typealias MakeEncoder = (_ width: Int, _ height: Int, _ kbps: Int, _ fps: Int) -> FrameEncoder?

    private let queue = DispatchQueue(label: "klein.remote.video", qos: .userInteractive)
    private let makeEncoder: MakeEncoder
    /// A finished record for stdout.
    private let send: (Data) -> Void
    /// No encoder could be had, or it keeps failing.
    private let failed: () -> Void

    private var pacer = FramePacer()
    private var quality = RemoteQuality()
    /// How much of the screen changed since the last frame.
    private var changed = 0.0
    private var encoder: FrameEncoder?
    /// `time`: nil once it was sent.
    private var picture: (buffer: CVPixelBuffer, time: Double?)?
    private var size: (width: Int, height: Int)?
    private var kbps = 8_000
    private var fps = 60
    private var seq: UInt32 = 0
    private var failures = 0
    private var timer: DispatchSourceTimer?

    init(makeEncoder: @escaping MakeEncoder, send: @escaping (Data) -> Void, failed: @escaping () -> Void) {
        self.makeEncoder = makeEncoder
        self.send = send
        self.failed = failed
    }

    func credit(_ n: Int) { queue.async { self.pacer.credit(n); self.step() } }

    func refresh() { queue.async { self.pacer.needKeyframe(); self.step() } }

    func bitrate(kbps: Int) {
        queue.async {
            self.kbps = min(200_000, max(150, kbps))
            self.encoder?.set(kbps: self.kbps)
        }
    }

    /// Pictures of another size, still on their way from before a change, are left out from now on.
    func expect(width: Int, height: Int, fps: Int) {
        queue.async {
            self.size = (width, height)
            if fps != self.fps { self.encoder = nil }
            self.fps = fps
            if let picture = self.picture?.buffer, CVPixelBufferGetWidth(picture) != width || CVPixelBufferGetHeight(picture) != height {
                self.forget()
            }
        }
    }

    /// Another display: what was last seen isn't it.
    func reset() { queue.async { self.forget() } }

    private func forget() {
        picture = nil
        pacer.forgetPicture()
    }

    func add(_ buffer: CVPixelBuffer, time: Double, changed: Double) {
        queue.async {
            if let size = self.size, CVPixelBufferGetWidth(buffer) != size.width || CVPixelBufferGetHeight(buffer) != size.height { return }
            self.picture = (buffer, time)
            self.changed = min(1, self.changed + changed)
            self.pacer.picture(now: hostTime())
            self.step()
        }
    }

    private func step() {
        timer?.cancel()
        timer = nil
        let now = hostTime()
        switch pacer.next(now: now) {
        case .idle: return
        case let .wait(until):
            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now() + max(0.001, until - now), leeway: .milliseconds(1))
            timer.setEventHandler { [weak self] in self?.step() }
            timer.resume()
            self.timer = timer
        case let .encode(keyframe):
            guard let picture else { return }
            encode(picture.buffer, time: picture.time ?? now, keyframe: keyframe, now: now)
        }
    }

    private func encode(_ buffer: CVPixelBuffer, time: Double, keyframe wanted: Bool, now: Double) {
        let (width, height) = (CVPixelBufferGetWidth(buffer), CVPixelBufferGetHeight(buffer))
        var keyframe = wanted
        if encoder?.width != width || encoder?.height != height {
            encoder = makeEncoder(width, height, kbps, fps)
            keyframe = true
        }
        guard let encoder else { return failed() }
        pacer.began(now: now)
        let (changed, pixels) = (self.changed, width * height)
        self.changed = 0
        let quantiser = quality.next(changed: changed, pixels: pixels, keyframe: keyframe, kbps: kbps, now: now)
        picture?.time = nil
        encoder.encode(buffer, time: time, keyframe: keyframe, quantiser: quantiser) { outcome in
            self.queue.async {
                if case let .frame(frame) = outcome {
                    self.quality.made(bytes: frame.accessUnit.count, changed: changed, pixels: pixels, keyframe: keyframe, kbps: self.kbps)
                } else {
                    self.changed = min(1, self.changed + changed)
                }
                self.finish(outcome, time: time, keyframe: keyframe)
            }
        }
    }

    private func finish(_ outcome: EncodeOutcome, time: Double, keyframe: Bool) {
        switch outcome {
        case let .frame(frame):
            failures = 0
            seq &+= 1
            pacer.sent(crisp: encoder.map { $0.takesQuantiser ? quality.crisp : nil } ?? nil)
            send(RemoteRecord.video(
                seq: seq, keyframe: frame.keyframe, time: UInt32(truncatingIfNeeded: Int64(time * 1000)),
                width: frame.width, height: frame.height, accessUnit: frame.accessUnit
            ))
        case .dropped:
            pacer.dropped(keyframe: keyframe, now: hostTime())
        case .failed:
            // A session that lost its hardware (sleep, a GPU reset) never recovers; a new one starts with a keyframe.
            failures += 1
            encoder = nil
            if failures > 20 { return failed() }
            pacer.dropped(keyframe: true, now: hostTime())
        }
        step()
    }
}
