// Who may start the helper. The helper disclaims its responsible process (see
// HelperMain.swift), so the Accessibility and Screen Recording grants for
// "Klein Computer" apply to whatever drives its stdin. A signed helper
// therefore serves only Klein itself: its parent must be Klein.app's main
// executable, signed by the same team as the helper. This builds that code
// requirement; KleinComputerMac checks the parent against it.

public enum LaunchCheck {
    /// Klein.app's bundle identifier: the main process, which starts the helper.
    public static let kleinIdentifier = "com.yvescomputer.klein"

    /// A team identifier as Apple issues them: ten uppercase letters and digits.
    public static func isTeamIdentifier(_ text: String) -> Bool {
        text.count == 10 && text.unicodeScalars.allSatisfy { ("A"..."Z").contains($0) || ("0"..."9").contains($0) }
    }

    /// The requirement Klein's main process must satisfy, or nil for a malformed team.
    public static func kleinRequirement(team: String) -> String? {
        guard isTeamIdentifier(team) else { return nil }
        return #"anchor apple generic and identifier "\#(kleinIdentifier)" and certificate leaf[subject.OU] = "\#(team)""#
    }
}
