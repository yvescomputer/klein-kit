// A second copy of the helper that does nothing but wait. The session tells
// it what is held down; when the session's end of the pipe closes, however it
// died, the guard lets go of whatever still is, and locks the Mac again if
// the session may have unlocked it.

import CoreGraphics
import Darwin
import Foundation
import KleinComputerCore
import KleinComputerMac

final class ReleaseGuard {
    static let argument = "--remote-guard"
    private let pipe: Int32
    private let ready: Int32
    private let lock = NSLock()
    private var held = RemoteHeld()
    private var relock = false
    private var told = RemoteHeld()

    /// Nil when it can't be started: the session goes on without.
    init?(path: String? = Bundle.main.executablePath) {
        guard let path else { return nil }
        var ends: [Int32] = [0, 0]
        var answers: [Int32] = [0, 0]
        guard Darwin.pipe(&ends) == 0, Darwin.pipe(&answers) == 0 else { return nil }
        var attributes: posix_spawnattr_t?
        var actions: posix_spawn_file_actions_t?
        guard posix_spawnattr_init(&attributes) == 0, posix_spawn_file_actions_init(&actions) == 0 else { return nil }
        defer {
            posix_spawnattr_destroy(&attributes)
            posix_spawn_file_actions_destroy(&actions)
            close(ends[0])
            close(answers[1])
        }
        // Its own session, so that a signal to the helper's group leaves it alone, and none of the
        // helper's files: holding stdout open would hide the helper's end from Klein.
        posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT))
        posix_spawn_file_actions_adddup2(&actions, ends[0], 0)
        posix_spawn_file_actions_adddup2(&actions, answers[1], 1)
        posix_spawn_file_actions_addopen(&actions, 2, "/dev/null", O_WRONLY, 0)
        // Its grants must be its own: the helper it would otherwise borrow them from is gone when it matters.
        _ = Responsibility.disclaim(&attributes)
        var environment = ProcessInfo.processInfo.environment
        environment["KLEIN_COMPUTER_DISCLAIMED"] = "1"
        let arguments: [String] = [path, "--remote-screen", ReleaseGuard.argument]
        let argv = arguments.map { strdup($0) } + [nil]
        let envp = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
        defer {
            argv.forEach { free($0) }
            envp.forEach { free($0) }
        }
        var pid: pid_t = 0
        guard posix_spawn(&pid, path, &actions, &attributes, argv, envp) == 0 else {
            close(ends[1])
            close(answers[0])
            return nil
        }
        pipe = ends[1]
        ready = answers[0]
        _ = fcntl(ready, F_SETFD, FD_CLOEXEC)
        _ = fcntl(pipe, F_SETFD, FD_CLOEXEC)
        _ = fcntl(pipe, F_SETNOSIGPIPE, 1)
        // A guard that hangs must not hang the session.
        _ = fcntl(pipe, F_SETFL, O_NONBLOCK)
    }

    /// Before anything is pressed: a guard still starting up when its parent dies is turned away as a stranger.
    func waitUntilReady() {
        var answer = pollfd(fd: ready, events: Int16(POLLIN), revents: 0)
        _ = poll(&answer, 1, 2_000)
    }

    func update(held: RemoteHeld) { tell { self.held = held } }

    func update(relock: Bool) { tell { self.relock = relock } }

    private func tell(_ change: () -> Void) {
        lock.lock()
        defer { lock.unlock() }
        change()
        var now = held
        now.relock = relock
        guard now != told else { return }
        told = now
        let line = Array(now.line.utf8)
        _ = write(pipe, line, line.count)
    }

    /// The guard process.
    static func run(mac: RemoteMac) -> Never {
        for number in [SIGTERM, SIGINT, SIGHUP, SIGPIPE] { signal(number, SIG_IGN) }
        write(STDOUT_FILENO, "1", 1)
        var held = RemoteHeld()
        while let line = readLine() { if let now = RemoteHeld(line: line) { held = now } }
        let point = CGEvent(source: nil)?.location ?? .zero
        for event in held.releases(x: point.x, y: point.y) { mac.post(event) }
        if held.relock {
            // The password may have gone in just before, and take a moment to be checked.
            for _ in 0..<30 {
                if !mac.locked {
                    mac.lock()
                    break
                }
                usleep(100_000)
            }
        }
        // Posted events are still on their way out.
        usleep(200_000)
        exit(0)
    }
}

enum ScreenLock {
    /// Locks, and waits a moment to see it happen.
    @discardableResult
    static func lock(poster: EventPoster) -> Bool {
        func settled() -> Bool {
            for _ in 0..<15 {
                if MacState.locked { return true }
                usleep(100_000)
            }
            return MacState.locked
        }
        if MacState.locked || MacState.lockScreen() && settled() { return true }
        // Control-Command-Q, the same thing by hand.
        for down in [true, false] {
            poster.post(.key(0x0C, down: down, repeated: false, flags: Modifiers([.control, .command]).rawValue, text: nil))
        }
        return settled()
    }
}
