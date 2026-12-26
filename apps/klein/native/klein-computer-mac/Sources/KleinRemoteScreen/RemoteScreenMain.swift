// `--remote-screen`: a person's live view and control of this Mac's screen,
// for Klein's remote control (docs/remote-control-internals.md). It runs in
// the same signed bundle as the background helper, so it has the Screen
// Recording and Accessibility grants "Klein Computer" already has, and is
// just as picky about who starts it.
//
//   --status            one `status` record, never prompting
//   --status --prompt   asks macOS for what is missing first; only for a click in Klein on this Mac

import AppKit
import Darwin
import Foundation
import KleinComputerCore
import KleinComputerMac

/// What the mode acts on: this Mac, or in tests a rehearsal of one (Tests/RemoteScreenRehearsal).
struct Stage {
    var mac: () -> RemoteMac = { RealMac() }
    var source: () -> FrameSource = { ScreenFrames() }
    var status: (_ viewOnly: Bool) -> JSON = RemoteScreenMain.status
}

public enum RemoteScreenMain {
    private static var watches: [Any] = []

    public static func run() -> Never { run(on: Stage()) }

    static func run(on stage: Stage) -> Never {
        Launcher.verifyOrExit()
        let arguments = CommandLine.arguments
        if arguments.contains(ReleaseGuard.argument) { ReleaseGuard.run(mac: stage.mac()) }
        Responsibility.relaunchDisclaimedIfNeeded()

        // No Dock icon, no menu bar, and never the active app.
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)

        let writer = RecordWriter()
        if arguments.contains("--status") {
            if arguments.contains("--prompt") {
                if !Permissions.accessibility { _ = Permissions.requestAccessibility() }
                if !Permissions.screenRecording { _ = Permissions.requestScreenRecording() }
            }
            writer.send(stage.status(false))
            writer.flush(within: 2)
            exit(0)
        }

        let parent = getppid()
        if parent <= 1 { exit(0) }
        let runner = Runner(writer: writer, stage: stage)
        for number in [SIGTERM, SIGINT, SIGHUP] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
            source.setEventHandler { runner.end(nil) }
            source.resume()
            watches.append(source)
        }
        let watch = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .global())
        watch.setEventHandler { runner.end(nil) }
        watch.resume()
        watches.append(watch)
        writer.onBroken = { runner.end(nil) }
        let reader = Thread { runner.read(STDIN_FILENO) }
        reader.qualityOfService = .userInteractive
        reader.start()
        RunLoop.main.run()
        exit(0)
    }

    static func status(viewOnly: Bool) -> JSON {
        RemoteMessage.status(
            displays: MacDisplays.all().map(\.info), locked: MacState.locked, accessibility: Permissions.accessibility,
            screenRecording: Permissions.screenRecording, viewOnly: viewOnly, onConsole: MacState.onConsole
        )
    }
}

/// Reads the messages and sees the process to its end.
private final class Runner {
    private let writer: RecordWriter
    private let lock = NSLock()
    private var ending = false
    private var session: RemoteSession?

    private let stage: Stage

    init(writer: RecordWriter, stage: Stage) {
        self.writer = writer
        self.stage = stage
    }

    func read(_ descriptor: Int32) {
        var lines = RemoteLines()
        var buffer = [UInt8](repeating: 0, count: 65_536)
        while true {
            let count = Darwin.read(descriptor, &buffer, buffer.count)
            if count == -1, errno == EINTR { continue }
            guard count > 0 else { return end(nil) }
            for line in lines.add(buffer[0..<count]) {
                // Says nothing about a line it doesn't understand: it may hold a password.
                guard let command = RemoteCommand.parse(line) else { continue }
                if case let .stop(relock) = command { return end(nil, relock: relock) }
                if let session {
                    session.handle(command)
                } else if case let .start(display, viewOnly, nested, relock) = command {
                    guard begin(display: display, viewOnly: viewOnly, nested: nested, relock: relock) else { return }
                }
            }
        }
    }

    private func begin(display: String?, viewOnly: Bool, nested: Bool, relock: Bool) -> Bool {
        let status = stage.status(viewOnly)
        writer.send(status)
        guard status["available"]?.bool == true else {
            end(status["message"]?.string ?? RemoteSession.gone)
            return false
        }
        let session = RemoteSession(
            mac: stage.mac(), source: stage.source(),
            makeEncoder: { H264Encoder(width: $0, height: $1, kbps: $2, fps: $3) },
            releaseGuard: viewOnly ? nil : ReleaseGuard(),
            display: display, viewOnly: viewOnly, nested: nested, relock: relock,
            send: { [writer] in writer.send($0) }, sendFrame: { [writer] in writer.send($0) },
            ended: { [weak self] message in self?.end(message) }
        )
        lock.lock()
        self.session = session
        lock.unlock()
        session.start()
        onMain { session.pointer.start() }
        return true
    }

    /// From any queue, a session's own included, so it does its work on none of them.
    func end(_ fatal: String?, relock: Bool = true) {
        lock.lock()
        defer { lock.unlock() }
        guard !ending else { return }
        ending = true
        let session = session
        DispatchQueue.global(qos: .userInitiated).async { [writer] in
            // Should anything hang, the guard finishes the job.
            DispatchQueue.global().asyncAfter(deadline: .now() + 4) { exit(1) }
            session?.finish(relock: relock)
            if let fatal { writer.send(RemoteMessage.fatal(fatal)) }
            writer.flush(within: 0.5)
            exit(fatal == nil ? 0 : 1)
        }
    }
}
