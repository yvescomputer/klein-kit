// klein-computer-mac: Klein Computer's macOS helper. See KleinComputerMac/HelperMain.swift,
// and KleinRemoteScreen/RemoteScreenMain.swift for `--remote-screen`.

import KleinComputerMac
import KleinRemoteScreen

if CommandLine.arguments.contains("--remote-screen") { RemoteScreenMain.run() }
HelperMain.run()
