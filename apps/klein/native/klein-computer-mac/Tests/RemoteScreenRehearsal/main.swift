// `--remote-screen` on a made-up Mac: it draws its own picture and writes
// down the input it gets, so that the real process, pipes, signals and guard
// included, can be tried without touching the computer it runs on.
//
// REHEARSAL: a folder. `log` collects "<pid> <event>" lines, `locked` exists
// while the Mac is locked, and `password` holds what unlocks it.

#if DEBUG
import CoreGraphics
import CoreVideo
import Foundation
@testable import KleinComputerCore
@testable import KleinRemoteScreen

let folder = URL(fileURLWithPath: ProcessInfo.processInfo.environment["REHEARSAL"] ?? NSTemporaryDirectory())

final class RehearsalMac: RemoteMac {
    private var typed = ""

    private func note(_ line: String) {
        let descriptor = open(folder.appendingPathComponent("log").path, O_WRONLY | O_APPEND | O_CREAT, 0o600)
        let bytes = Array("\(getpid()) \(line)\n".utf8)
        write(descriptor, bytes, bytes.count)
        close(descriptor)
    }

    private var lockFile: String { folder.appendingPathComponent("locked").path }

    static let display = MacDisplay(id: 1, info: RemoteDisplayInfo(
        id: "rehearsal", name: "Rehearsal", frame: Rect(x: 0, y: 0, width: 1440, height: 900), scale: 2, primary: true
    ))
    func displays() -> [MacDisplay] { [RehearsalMac.display] }
    var locked: Bool { FileManager.default.fileExists(atPath: lockFile) }
    var asleep: Bool { false }
    func secure(ask: Bool) -> Bool { false }
    var onConsole: Bool { true }
    var accessibility: Bool { true }
    func post(_ event: RemoteEvent) {
        switch event {
        case let .key(code, down, repeated, _, text):
            note("key \(code) \(down ? repeated ? "repeat" : "down" : "up")")
            if down { typed += text.map { String(decoding: $0, as: UTF16.self) } ?? "" }
            if down, code == 0x24, let password = try? String(contentsOf: folder.appendingPathComponent("password"), encoding: .utf8),
               typed.hasSuffix(password)
            {
                try? FileManager.default.removeItem(atPath: lockFile)
            }
        case let .modifier(code, flags): note("modifier \(code) \(flags == 0 ? "up" : "down")")
        case let .mouse(kind, button, _, _, _, _): note("mouse \(button.rawValue) \(kind)")
        default: note("other")
        }
    }
    var sinceKeyPress: Double { 0 }
    func holdAwake() { note("session") }
    func wake() {}
    func letSleep() {}
    func lock() {
        note("lock")
        FileManager.default.createFile(atPath: lockFile, contents: nil)
    }
    func layout(forText: Bool) -> RemoteLayout { .us }
    var changedInputSource: Bool { false }
    func restoreInputSource() {}
}

/// A bar that crosses a ruled page, sixty times a second.
final class RehearsalFrames: FrameSource {
    var onFrame: ((CVPixelBuffer, Double, Double) -> Void)?
    var onEnd: ((CaptureEnd) -> Void)?
    private let queue = DispatchQueue(label: "rehearsal")
    private var timer: DispatchSourceTimer?
    private var count = 0

    func start(_ target: CaptureTarget) {
        queue.async { [self] in
            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now(), repeating: 1.0 / Double(target.fps))
            timer.setEventHandler { [weak self] in self?.draw(target.width, target.height) }
            self.timer = timer
            timer.resume()
        }
    }

    func stop() { queue.async { self.timer = nil } }

    private func draw(_ width: Int, _ height: Int) {
        var made: CVPixelBuffer?
        CVPixelBufferCreate(
            nil, width, height, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &made
        )
        guard let picture = made else { return }
        count += 1
        CVPixelBufferLockBaseAddress(picture, [])
        let luma = CVPixelBufferGetBaseAddressOfPlane(picture, 0)!
        let row = CVPixelBufferGetBytesPerRowOfPlane(picture, 0)
        let bar = count * 8 % max(1, width - 40)
        for y in 0..<height {
            memset(luma + y * row, y % 20 < 2 ? 90 : 225, width)
            memset(luma + y * row + bar, 30, 40)
        }
        memset(CVPixelBufferGetBaseAddressOfPlane(picture, 1)!, 128, height / 2 * CVPixelBufferGetBytesPerRowOfPlane(picture, 1))
        CVPixelBufferUnlockBaseAddress(picture, [])
        onFrame?(picture, hostTime(), 0.06)
    }
}

RemoteScreenMain.run(on: Stage(
    mac: { RehearsalMac() }, source: { RehearsalFrames() },
    status: { viewOnly in
        RemoteMessage.status(
            displays: [RehearsalMac.display.info], locked: RehearsalMac().locked, accessibility: true, screenRecording: true, viewOnly: viewOnly
        )
    }
))
#endif
