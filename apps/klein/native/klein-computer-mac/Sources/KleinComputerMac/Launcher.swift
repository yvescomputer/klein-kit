// Checks who started the helper, before it disclaims its responsible process
// and before it reads a single request.
//
// The disclaim (HelperMain.swift) makes macOS judge the helper by its own
// grants, "Klein Computer", whoever starts it. Without this check, any local
// process (an agent's shell tool included) could exec the helper from inside
// Klein.app and drive the user's apps with those grants, past Klein's
// allowlist, approvals, Stop and audit log. So a signed helper serves only:
//
// - Klein's main process: Klein.app's executable, signed by the helper's own
//   team (LaunchCheck.kleinRequirement), or
// - itself, for the disclaimed re-exec (KLEIN_COMPUTER_DISCLAIMED=1): the
//   parent must satisfy the helper's own designated requirement. Setting that
//   variable by hand gets nothing: the parent is then not the helper.
//
// The parent is re-read after the check, so one that exits meanwhile (and
// whose pid could be reused) fails it. An ad-hoc signed helper (development
// builds, CI) has no team: its grants are tied to that one build's hash, and
// the check is skipped. Electron's fuses (apps/klein/build/after-pack.mjs)
// keep Klein.app itself from being turned into a Node or inspector shell that
// would pass it.

import Darwin
import Foundation
import KleinComputerCore
import Security

package enum Launcher {
    /// Exit status when the parent may not use the helper.
    static let refusedStatus: Int32 = 77

    /// The helper's own signature: its static code, team (nil when ad-hoc) and designated requirement.
    static func own() -> (team: String?, requirement: SecRequirement?) {
        var code: SecCode?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code else { return (nil, nil) }
        var staticCode: SecStaticCode?
        guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode else { return (nil, nil) }
        var info: CFDictionary?
        var team: String?
        if SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: UInt32(kSecCSSigningInformation)), &info) == errSecSuccess,
           let fields = info as? [String: Any]
        {
            team = fields[kSecCodeInfoTeamIdentifier as String] as? String
        }
        var requirement: SecRequirement?
        if SecCodeCopyDesignatedRequirement(staticCode, [], &requirement) != errSecSuccess { requirement = nil }
        return (team, requirement)
    }

    /// The running code of process `pid`.
    static func code(of pid: pid_t) -> SecCode? {
        var code: SecCode?
        let attributes = [kSecGuestAttributePid as String: NSNumber(value: pid)] as CFDictionary
        guard SecCodeCopyGuestWithAttributes(nil, attributes, [], &code) == errSecSuccess else { return nil }
        return code
    }

    static func requirement(_ text: String) -> SecRequirement? {
        var requirement: SecRequirement?
        guard SecRequirementCreateWithString(text as CFString, [], &requirement) == errSecSuccess else { return nil }
        return requirement
    }

    /// Why `parent` may not use the helper, or nil when it may.
    static func refusal(parent: pid_t, environment: [String: String]) -> String? {
        if parent <= 1 { return "it has no parent process" }
        let (team, ownRequirement) = own()
        // Development builds only: a requirement to test the check with. Ignored once the helper has a team.
        let testRequirement = team == nil ? environment["KLEIN_COMPUTER_TEST_LAUNCHER_REQUIREMENT"] : nil
        if team == nil, testRequirement == nil { return nil }
        let required: SecRequirement?
        let who: String
        if environment["KLEIN_COMPUTER_DISCLAIMED"] == "1" {
            required = ownRequirement
            who = "Klein Computer itself"
        } else if let team {
            required = LaunchCheck.kleinRequirement(team: team).flatMap { Launcher.requirement($0) }
            who = "Klein (\(LaunchCheck.kleinIdentifier)) signed by team \(team)"
        } else {
            required = testRequirement.flatMap { Launcher.requirement($0) }
            who = "the test requirement"
        }
        guard let required else { return "Klein Computer could not build its launcher requirement" }
        guard let code = code(of: parent) else { return "macOS could not identify the process that started it (\(parent))" }
        guard SecCodeCheckValidity(code, [], required) == errSecSuccess else {
            return "the process that started it (\(parent)) is not \(who)"
        }
        guard getppid() == parent else { return "the process that started it exited during the check" }
        return nil
    }

    /// Exits unless the process that started the helper may use it.
    package static func verifyOrExit() {
        guard let reason = refusal(parent: getppid(), environment: ProcessInfo.processInfo.environment) else { return }
        FileHandle.standardError.write(Data("klein-computer-mac: refusing to run: \(reason). Only Klein starts Klein Computer.\n".utf8))
        exit(refusedStatus)
    }
}
