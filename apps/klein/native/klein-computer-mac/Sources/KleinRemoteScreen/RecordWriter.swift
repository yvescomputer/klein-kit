// Records to Klein over stdout, in order, without holding anyone up.

import Darwin
import Foundation
import KleinComputerCore

final class RecordWriter {
    private let queue = DispatchQueue(label: "klein.remote.writer", qos: .userInteractive)
    private let descriptor: Int32
    private var broken = false
    /// Klein is gone.
    var onBroken: (() -> Void)?

    init(descriptor: Int32 = STDOUT_FILENO) {
        self.descriptor = descriptor
        // A closed pipe is an error to handle, not a signal to die of.
        signal(SIGPIPE, SIG_IGN)
    }

    func send(_ message: JSON) { send(RemoteRecord.message(message)) }

    func send(_ record: Data) { queue.async { self.write(record) } }

    /// Waits for what was sent, but not for a reader that stopped reading.
    func flush(within seconds: Double) {
        let done = DispatchSemaphore(value: 0)
        queue.async { done.signal() }
        _ = done.wait(timeout: .now() + seconds)
    }

    private func write(_ record: Data) {
        guard !broken else { return }
        let worked = record.withUnsafeBytes { bytes -> Bool in
            var offset = 0
            while offset < bytes.count {
                let count = Darwin.write(descriptor, bytes.baseAddress! + offset, bytes.count - offset)
                if count > 0 {
                    offset += count
                } else if count == -1, errno == EINTR || errno == EAGAIN {
                    if errno == EAGAIN { usleep(1000) }
                } else {
                    return false
                }
            }
            return true
        }
        if !worked {
            broken = true
            onBroken?()
        }
    }
}
