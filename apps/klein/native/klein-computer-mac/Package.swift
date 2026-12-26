// swift-tools-version:5.9
//
// klein-computer-mac: Klein Computer's macOS helper. Klein runs it as a child
// process and talks to it over stdin/stdout, one JSON object per line.
//
// - KleinComputerCore is Foundation only: the wire protocol, key names, the
//   hard-block policy, screenshot geometry, the accessibility tree text and
//   every route decision. It builds and tests on Linux too.
// - KleinComputerMac is the macOS shell around it: Accessibility,
//   CoreGraphics events posted to one process, ScreenCaptureKit, NSWorkspace,
//   keyboard layouts, permissions, and the stdio loop.
// - KleinRemoteScreen is `--remote-screen`: a person's live view and control of
//   the whole screen from another device. It alone posts to the user's own
//   input stream, and KleinComputerMac can't reach it (check-background.sh).
// - klein-computer-mac is the executable. build-native.mjs wraps it in
//   "Klein Computer.app" (Info.plist next to this file).

import PackageDescription

var products: [Product] = []
var targets: [Target] = [
    .target(name: "KleinComputerCore"),
    .testTarget(name: "KleinComputerCoreTests", dependencies: ["KleinComputerCore"]),
]

#if os(macOS)
products.append(.executable(name: "klein-computer-mac", targets: ["klein-computer-mac"]))
targets += [
    .target(
        name: "KleinComputerMac",
        dependencies: ["KleinComputerCore"],
        linkerSettings: [
            .linkedFramework("AppKit"),
            .linkedFramework("ApplicationServices"),
            .linkedFramework("Carbon"),
            .linkedFramework("ImageIO"),
            .linkedFramework("ScreenCaptureKit"),
            .linkedFramework("Security"),
        ]
    ),
    .target(
        name: "KleinRemoteScreen",
        dependencies: ["KleinComputerCore", "KleinComputerMac"],
        linkerSettings: [
            .linkedFramework("AppKit"),
            .linkedFramework("Carbon"),
            .linkedFramework("CoreMedia"),
            .linkedFramework("CoreVideo"),
            .linkedFramework("IOKit"),
            .linkedFramework("ScreenCaptureKit"),
            .linkedFramework("VideoToolbox"),
        ]
    ),
    .executableTarget(name: "klein-computer-mac", dependencies: ["KleinComputerMac", "KleinRemoteScreen"]),
    .testTarget(name: "KleinComputerMacTests", dependencies: ["KleinComputerMac", "KleinComputerCore"]),
    // The whole `--remote-screen` process on a made-up Mac, for the tests to start and kill. Never shipped.
    .executableTarget(
        name: "remote-screen-rehearsal", dependencies: ["KleinRemoteScreen", "KleinComputerCore"], path: "Tests/RemoteScreenRehearsal"
    ),
    .testTarget(name: "KleinRemoteScreenTests", dependencies: ["KleinRemoteScreen", "KleinComputerCore", "remote-screen-rehearsal"]),
]
#endif

let package = Package(
    name: "klein-computer-mac",
    // ScreenCaptureKit's one-shot window screenshot (SCScreenshotManager) is macOS 14+.
    platforms: [.macOS(.v14)],
    products: products,
    targets: targets
)
