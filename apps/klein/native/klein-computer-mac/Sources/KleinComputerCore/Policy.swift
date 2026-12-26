// Apps an agent may never use on macOS, whatever the user's settings say,
// and the classes Klein only allows behind a warning. The tables live in
// PolicyData.swift, generated from packages/computer/assets/macos-policy.json
// (the same file Klein's TypeScript side reads through
// packages/computer/src/macos/policy.ts), so both sides agree; a test on each
// side runs the same cases (packages/computer/test/fixtures/macos-policy-cases.json).
//
// The helper enforces hard blocks itself, below Klein's own policy layer: it
// refuses to read, capture or act on a blocked app's windows even if asked.

public struct BlockRule {
    public let reason: String
    public let bundleIds: [String]
    public let bundlePrefixes: [String]
    public let processNames: [String]
}

public struct ClassRule {
    public let appClass: String
    public let bundleIds: [String]
    public let bundlePrefixes: [String]
}

public struct AppIdentity: Equatable {
    public let bundleId: String?
    /// The localized app name or the process name.
    public let name: String?
    /// The executable's file name.
    public let executable: String?

    public init(bundleId: String?, name: String?, executable: String? = nil) {
        self.bundleId = bundleId
        self.name = name
        self.executable = executable
    }
}

public enum Policy {
    public static var hardBlocks: [BlockRule] { PolicyData.hardBlocks }
    public static var classes: [ClassRule] { PolicyData.classes }

    static func bundleMatches(_ bundleId: String?, ids: [String], prefixes: [String]) -> Bool {
        guard let bundleId = bundleId?.lowercased(), !bundleId.isEmpty else { return false }
        if ids.contains(where: { $0.lowercased() == bundleId }) { return true }
        return prefixes.contains { prefix in
            let lowered = prefix.lowercased()
            // "com.openai." covers com.openai.chat; "com.coreauth" also covers com.coreautha.
            return bundleId.hasPrefix(lowered) || (lowered.hasSuffix(".") && bundleId == String(lowered.dropLast()))
        }
    }

    /// Why `app` can never be used, or nil.
    ///
    /// `pid` is the app's process and `kleinPids` are Klein's own processes
    /// (the helper's parent and every pid Klein names in `hello`): a
    /// development build runs as "Electron" (com.github.Electron), which no
    /// identity rule can tell apart from other Electron apps.
    public static func hardBlock(_ app: AppIdentity, pid: Int32? = nil, kleinPids: Set<Int32> = []) -> String? {
        if let pid, kleinPids.contains(pid) { return "klein" }
        let names = [app.name, app.executable].compactMap { $0?.lowercased() }.filter { !$0.isEmpty }
        for rule in hardBlocks {
            if bundleMatches(app.bundleId, ids: rule.bundleIds, prefixes: rule.bundlePrefixes) { return rule.reason }
            if names.contains(where: { name in rule.processNames.contains { $0.lowercased() == name } }) { return rule.reason }
        }
        return nil
    }

    /// The warn-gated class of `app` ("terminal", "file-manager", "system-settings"), or nil.
    public static func appClass(_ app: AppIdentity) -> String? {
        classes.first { bundleMatches(app.bundleId, ids: $0.bundleIds, prefixes: $0.bundlePrefixes) }?.appClass
    }

    public static func blockText(_ reason: String) -> String {
        switch reason {
        case "klein": return "Klein itself"
        case "agent-app": return "another AI agent app"
        case "password-manager": return "a password manager or the keychain"
        case "auth-prompt": return "a password, permission or authentication prompt"
        case "lock-screen": return "the lock screen"
        case "launcher": return "part of the system UI (Dock, menu bar, Spotlight or a launcher)"
        default: return "off limits"
        }
    }
}
