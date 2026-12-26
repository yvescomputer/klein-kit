// Apps: who owns a window, which apps are installed, and launching one
// without bringing it to the front.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import KleinComputerCore

package enum Permissions {
    /// Checked without prompting.
    package static var accessibility: Bool { AXIsProcessTrusted() }
    /// Checked without prompting.
    package static var screenRecording: Bool { CGPreflightScreenCaptureAccess() }

    /// Shows macOS's Accessibility prompt. Only from an explicit button in Settings > Computer use.
    package static func requestAccessibility() -> Bool {
        AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
    }

    /// Shows macOS's Screen Recording prompt. Only from an explicit button in Settings > Computer use.
    package static func requestScreenRecording() -> Bool {
        CGRequestScreenCaptureAccess()
    }

    static func requireAccessibility() throws {
        guard accessibility else {
            throw HelperError(
                .permissionRequired,
                "Klein Computer needs Accessibility permission. The user can grant it in Settings > Computer use (or System Settings > Privacy & Security > Accessibility)."
            )
        }
    }

    static func requireScreenRecording() throws {
        guard screenRecording else {
            throw HelperError(
                .permissionRequired,
                "Klein Computer needs Screen Recording permission for screenshots. The user can grant it in Settings > Computer use (or System Settings > Privacy & Security > Screen & System Audio Recording)."
            )
        }
    }
}

struct InstalledApp {
    let bundleId: String
    let name: String
    let url: URL
    let executable: String?

    var identity: AppIdentity { AppIdentity(bundleId: bundleId, name: name, executable: executable) }
}

enum Apps {
    static func identity(_ pid: pid_t, ownerName: String? = nil) -> AppIdentity {
        let app = NSRunningApplication(processIdentifier: pid)
        return AppIdentity(
            bundleId: app?.bundleIdentifier,
            name: app?.localizedName ?? ownerName,
            executable: app?.executableURL?.lastPathComponent
        )
    }

    /// An app that may not be running yet, from its bundle.
    static func identity(bundleId: String) -> AppIdentity {
        let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId)
        let bundle = url.flatMap { Bundle(url: $0) }
        let name = (bundle?.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
            ?? (bundle?.object(forInfoDictionaryKey: "CFBundleName") as? String)
        return AppIdentity(bundleId: bundleId, name: name, executable: bundle?.executableURL?.lastPathComponent)
    }

    static func isHidden(_ pid: pid_t) -> Bool {
        onMain { NSRunningApplication(processIdentifier: pid)?.isHidden ?? false }
    }

    /// Apps in the usual folders, one level deep (and Utilities).
    static func installed() -> [InstalledApp] {
        let fileManager = FileManager.default
        var folders = [
            URL(fileURLWithPath: "/Applications"),
            URL(fileURLWithPath: "/Applications/Utilities"),
            URL(fileURLWithPath: "/System/Applications"),
            URL(fileURLWithPath: "/System/Applications/Utilities"),
        ]
        folders.append(fileManager.homeDirectoryForCurrentUser.appendingPathComponent("Applications"))
        var seen = Set<String>()
        var apps: [InstalledApp] = []
        for folder in folders {
            guard let items = try? fileManager.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) else { continue }
            for url in items where url.pathExtension == "app" {
                guard let bundle = Bundle(url: url), let id = bundle.bundleIdentifier, !seen.contains(id) else { continue }
                seen.insert(id)
                let name = (bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
                    ?? (bundle.object(forInfoDictionaryKey: "CFBundleName") as? String)
                    ?? url.deletingPathExtension().lastPathComponent
                apps.append(InstalledApp(bundleId: id, name: name, url: url, executable: bundle.executableURL?.lastPathComponent))
            }
        }
        return apps
    }

    /// Launches an app (optionally opening a URL with it) without activating it.
    /// Returns its pid once LaunchServices has started it.
    static func launch(bundleId: String, arguments: [String], url: URL?) throws -> pid_t {
        guard let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) else {
            throw HelperError(.noSuchApp, "no app with id \(bundleId) is installed; list_apps shows the ones that are")
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        configuration.addsToRecentItems = false
        configuration.promptsUserIfNeeded = false
        configuration.arguments = arguments
        let box = Box<Result<pid_t, Error>>()
        let done = DispatchSemaphore(value: 0)
        let finish: (NSRunningApplication?, Error?) -> Void = { app, error in
            if let app {
                box.value = .success(app.processIdentifier)
            } else {
                box.value = .failure(HelperError(.failed, "macOS could not open \(bundleId): \(error?.localizedDescription ?? "unknown error")"))
            }
            done.signal()
        }
        if let url {
            NSWorkspace.shared.open([url], withApplicationAt: appURL, configuration: configuration, completionHandler: finish)
        } else {
            NSWorkspace.shared.openApplication(at: appURL, configuration: configuration, completionHandler: finish)
        }
        if done.wait(timeout: .now() + 15) == .timedOut {
            throw HelperError(.timeout, "\(bundleId) did not start within 15 seconds")
        }
        guard let result = box.value else { throw HelperError(.failed, "launching \(bundleId) did not finish") }
        return try result.get()
    }
}
