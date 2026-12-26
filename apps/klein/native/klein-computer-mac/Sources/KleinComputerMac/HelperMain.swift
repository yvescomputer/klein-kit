// The helper process: stdin/stdout JSON lines on a worker thread, while the
// main thread stays in its run loop so NSWorkspace (frontmost app, hidden
// apps, activation notifications) and Text Input Sources stay current. A
// reader thread takes Klein's {"cancel": id} lines as they come, so a Stop
// reaches the request the worker is on (see Cancellation).

import AppKit
import Darwin
import Foundation
import KleinComputerCore

/// The disclaimed child, for the parent's signal handlers.
private var disclaimedChild: pid_t = 0

/// macOS attributes Accessibility and Screen Recording to a process's
/// "responsible" app, which for a child of Klein is Klein.app: the grant would
/// cover all of Electron, and in development go to Electron or the terminal.
/// The helper re-runs itself with responsibility disclaimed (the same private
/// call Chromium, LLDB and Terminal use for their children), so the grant
/// names the helper's own bundle, "Klein Computer", and nothing else. stdin
/// and stdout are inherited, so Klein still talks to it over the same pipes.
/// Because the grants then follow the helper rather than its caller,
/// Launcher.verifyOrExit() first makes sure the caller is Klein.
package enum Responsibility {
    typealias SetDisclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32

    /// Makes a process spawned with `attributes` its own responsible one. False when macOS no longer offers that.
    package static func disclaim(_ attributes: inout posix_spawnattr_t?) -> Bool {
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim") else { return false }
        return unsafeBitCast(symbol, to: SetDisclaim.self)(&attributes, 1) == 0
    }

    package static func relaunchDisclaimedIfNeeded() {
        let environment = ProcessInfo.processInfo.environment
        if environment["KLEIN_COMPUTER_DISCLAIMED"] == "1" || environment["KLEIN_COMPUTER_NO_DISCLAIM"] == "1" { return }
        guard let path = Bundle.main.executablePath else { return }
        var attributes: posix_spawnattr_t?
        guard posix_spawnattr_init(&attributes) == 0 else { return }
        defer { posix_spawnattr_destroy(&attributes) }
        guard disclaim(&attributes) else { return }

        var childEnvironment = environment
        childEnvironment["KLEIN_COMPUTER_DISCLAIMED"] = "1"
        childEnvironment["KLEIN_COMPUTER_KLEIN_PID"] = String(getppid())
        let argv = ([path] + CommandLine.arguments.dropFirst()).map { strdup($0) } + [nil]
        let envp = childEnvironment.map { strdup("\($0.key)=\($0.value)") } + [nil]
        defer {
            argv.forEach { free($0) }
            envp.forEach { free($0) }
        }
        var pid: pid_t = 0
        guard posix_spawn(&pid, path, nil, &attributes, argv, envp) == 0 else { return }

        // The parent only relays: termination signals go to the child, and it exits with the child's status.
        disclaimedChild = pid
        for signalNumber in [SIGTERM, SIGINT, SIGHUP] {
            signal(signalNumber) { received in
                if disclaimedChild > 0 { kill(disclaimedChild, received) }
            }
        }
        var status: Int32 = 0
        while waitpid(pid, &status, 0) == -1, errno == EINTR {}
        let signalled = status & 0x7F
        exit(signalled == 0 ? (status >> 8) & 0xFF : 128 + signalled)
    }
}

public enum HelperMain {
    static var parentWatch: DispatchSourceProcess?

    public static func run() -> Never {
        // Before the disclaim lends the helper its own grants: only Klein may drive it.
        Launcher.verifyOrExit()
        Responsibility.relaunchDisclaimedIfNeeded()
        // Every AX element, not just app elements, gives up on a busy app after AX.messagingTimeout.
        AX.setGlobalTimeout()

        var kleinPids: Set<pid_t> = [getppid()]
        if let text = ProcessInfo.processInfo.environment["KLEIN_COMPUTER_KLEIN_PID"], let pid = pid_t(text), pid > 1 {
            kleinPids.insert(pid)
        }
        let parent = getppid()
        if parent <= 1 { exit(0) }

        // No Dock icon, no menu bar, and never the active app.
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        ForegroundMonitor.shared.start()

        let helper = Helper(kleinPids: kleinPids)
        let requests = RequestLines()
        // Exit with the process that started us, so a killed Klein never leaves a
        // helper behind; but only once the action under way is done, its
        // after-check included, so the user's focus is still given back. The
        // worker exits when it runs out; a stuck one gets 10 s.
        let watch = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .global())
        watch.setEventHandler {
            requests.abandon()
            DispatchQueue.global().asyncAfter(deadline: .now() + 10) { exit(0) }
        }
        watch.resume()
        parentWatch = watch
        let reader = Thread {
            while let line = readLine(strippingNewline: true) {
                if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
                if let id = Cancellation.id(in: line) {
                    helper.cancellation.cancel(id)
                    // Klein's Stop: the agent cursor leaves with it.
                    AgentCursor.shared.hide()
                    continue
                }
                requests.push(line)
            }
            requests.close()
        }
        reader.start()
        let worker = Thread {
            while let line = requests.pop() {
                let response = helper.handle(line) + "\n"
                FileHandle.standardOutput.write(Data(response.utf8))
            }
            exit(0)
        }
        worker.stackSize = 8 << 20
        worker.start()
        RunLoop.main.run()
        exit(0)
    }
}
