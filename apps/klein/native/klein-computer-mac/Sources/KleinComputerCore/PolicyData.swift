// Generated from packages/computer/assets/macos-policy.json by
// packages/computer/scripts/gen-macos-policy.mjs. Do not edit by hand.

enum PolicyData {
    static let hardBlocks: [BlockRule] = [
        BlockRule(
            reason: "klein",
            bundleIds: [
                "com.yvescomputer.klein",
            ],
            bundlePrefixes: [
                "com.yvescomputer.klein.",
            ],
            processNames: [
                "Klein",
                "klein-computer-mac",
            ]
        ),
        BlockRule(
            reason: "agent-app",
            bundleIds: [],
            bundlePrefixes: [
                "com.openai.",
                "com.anthropic.",
            ],
            processNames: [
                "ChatGPT",
                "Codex",
                "Claude",
            ]
        ),
        BlockRule(
            reason: "password-manager",
            bundleIds: [
                "com.apple.Passwords",
                "com.apple.keychainaccess",
                "com.bitwarden.desktop",
                "org.keepassxc.keepassxc",
                "com.sinew.Enpass-Desktop",
                "in.sinew.Enpass-Desktop",
            ],
            bundlePrefixes: [
                "com.1password.",
                "com.agilebits.",
                "com.bitwarden.",
                "org.keepassxc.",
                "com.lastpass.",
                "com.dashlane.",
                "me.proton.pass.",
                "com.keepersecurity.",
                "com.nordsec.nordpass",
                "com.roboform.",
            ],
            processNames: [
                "1Password",
                "Bitwarden",
                "KeePassXC",
                "Passwords",
                "Keychain Access",
                "Enpass",
                "Proton Pass",
                "Dashlane",
                "LastPass",
            ]
        ),
        BlockRule(
            reason: "auth-prompt",
            bundleIds: [
                "com.apple.SecurityAgent",
                "com.apple.UserNotificationCenter",
                "com.apple.accessibility.universalAccessAuthWarn",
                "com.apple.LocalAuthentication.UIAgent",
                "com.apple.AuthenticationServicesCore.AuthenticationServicesAgent",
                "com.apple.CoreAuthUI",
                "com.apple.ScreenSharing.SSAuthAgent",
                "com.apple.CloudKit.ShareBear",
            ],
            bundlePrefixes: [
                "com.apple.security.",
                "com.apple.coreauth",
            ],
            processNames: [
                "SecurityAgent",
                "coreautha",
                "coreauthd",
                "UserNotificationCenter",
                "universalAccessAuthWarn",
                "AuthenticationServicesAgent",
                "LocalAuthenticationRemoteService",
                "pinentry-mac",
                "ssh-askpass",
            ]
        ),
        BlockRule(
            reason: "lock-screen",
            bundleIds: [
                "com.apple.loginwindow",
                "com.apple.ScreenSaver.Engine",
                "com.apple.screensaver",
            ],
            bundlePrefixes: [],
            processNames: [
                "loginwindow",
                "ScreenSaverEngine",
            ]
        ),
        BlockRule(
            reason: "launcher",
            bundleIds: [
                "com.apple.dock",
                "com.apple.Spotlight",
                "com.apple.systemuiserver",
                "com.apple.controlcenter",
                "com.apple.notificationcenterui",
                "com.apple.WindowManager",
                "com.apple.TextInputMenuAgent",
                "com.raycast.macos",
                "com.runningwithcrayons.Alfred",
                "com.apple.launchpad.launcher",
            ],
            bundlePrefixes: [],
            processNames: [
                "Dock",
                "Spotlight",
                "SystemUIServer",
                "ControlCenter",
                "NotificationCenter",
                "WindowManager",
                "Raycast",
                "Alfred",
            ]
        ),
    ]

    static let classes: [ClassRule] = [
        ClassRule(
            appClass: "terminal",
            bundleIds: [
                "com.apple.Terminal",
                "com.googlecode.iterm2",
                "dev.warp.Warp-Stable",
                "dev.warp.Warp",
                "com.mitchellh.ghostty",
                "net.kovidgoyal.kitty",
                "io.alacritty",
                "org.alacritty",
                "com.github.wez.wezterm",
                "co.zeit.hyper",
                "com.apple.ScriptEditor2",
                "com.apple.Automator",
                "com.apple.shortcuts",
                "com.panic.Prompt3",
                "com.termius-dmg.mac",
            ],
            bundlePrefixes: []
        ),
        ClassRule(
            appClass: "file-manager",
            bundleIds: [
                "com.apple.finder",
                "com.binarynights.ForkLift",
                "com.binarynights.ForkLift-3",
                "com.cocoatech.PathFinder",
                "com.mac.utility.commander.one",
            ],
            bundlePrefixes: []
        ),
        ClassRule(
            appClass: "system-settings",
            bundleIds: [
                "com.apple.systempreferences",
                "com.apple.Settings",
                "com.apple.DiskUtility",
                "com.apple.ActivityMonitor",
                "com.apple.Console",
                "com.apple.MigrateAssistant",
                "com.apple.BootCampAssistant",
                "com.apple.SystemProfiler",
                "com.apple.airport.airportutility",
                "com.apple.audio.AudioMIDISetup",
                "com.apple.ColorSyncUtility",
                "com.apple.DirectoryUtility",
                "com.apple.Ticket-Viewer",
            ],
            bundlePrefixes: [
                "com.apple.preference.",
                "com.apple.settings.",
            ]
        ),
    ]
}
